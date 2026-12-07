/**
 * Raw Coingecko API response shapes (only the fields we read).
 *
 * `/onchain/*` endpoints are JSON:API and return most numbers as strings,
 * sometimes with 40+ decimal digits, and many fields can be null. Everything
 * is typed as optional/nullable on purpose: parse defensively.
 */

export type CoinGeckoPlan = "demo" | "pro";

export type NumLike = string | number | null | undefined;

export interface JsonApiRef {
  id: string;
  type: string;
}

export interface TxWindow {
  buys?: number | null;
  sells?: number | null;
  buyers?: number | null;
  sellers?: number | null;
  unique_traders?: number | null;
}

export interface RawLaunchpadDetails {
  graduation_percentage?: NumLike;
  completed?: boolean | null;
  completed_at?: string | null;
  migrated_destination_pool_address?: string | null;
}

export interface RawPoolAttributes {
  address?: string;
  name?: string | null;
  pool_created_at?: string | null;
  reserve_in_usd?: NumLike;
  /** Price of the pool's base token (pool lists such as trending_pools). */
  base_token_price_usd?: NumLike;
  token_price_usd?: NumLike;
  fdv_usd?: NumLike;
  market_cap_usd?: NumLike;
  volume_usd?: Partial<Record<"m5" | "m15" | "m30" | "h1" | "h6" | "h24", NumLike>> | null;
  price_change_percentage?: Partial<Record<"m5" | "m15" | "m30" | "h1" | "h6" | "h24", NumLike>> | null;
  transactions?: Partial<Record<"m5" | "m15" | "m30" | "h1" | "h6" | "h24", TxWindow | null>> | null;
}

export interface RawPool {
  id: string;
  type: "pool";
  attributes: RawPoolAttributes;
  relationships?: {
    base_token?: { data?: JsonApiRef | null };
    quote_token?: { data?: JsonApiRef | null };
    dex?: { data?: JsonApiRef | null };
  };
}

/** Token object embedded in `included[]` of pool searches. */
export interface RawIncludedToken {
  id: string;
  type: "token";
  attributes: {
    address?: string;
    name?: string | null;
    symbol?: string | null;
    decimals?: number | null;
    image_url?: string | null;
    coingecko_coin_id?: string | null;
  };
}

export interface RawIncludedDex {
  id: string;
  type: "dex";
  attributes?: { name?: string | null };
}

export type RawIncluded = RawPool | RawIncludedToken | RawIncludedDex;

/** GET /onchain/search/pools and GET /onchain/networks/solana/tokens/{mint}/pools */
export interface RawPoolListResponse {
  data?: RawPool[];
  included?: RawIncluded[];
}

export interface RawTokenAttributes {
  address?: string;
  name?: string | null;
  symbol?: string | null;
  decimals?: number | null;
  image_url?: string | null;
  coingecko_coin_id?: string | null;
  price_usd?: NumLike;
  fdv_usd?: NumLike;
  market_cap_usd?: NumLike;
  total_reserve_in_usd?: NumLike;
  volume_usd?: { h24?: NumLike } | null;
  total_supply?: NumLike;
  normalized_total_supply?: NumLike;
  launchpad_details?: RawLaunchpadDetails | null;
}

export interface RawToken {
  id: string;
  type: "token";
  attributes: RawTokenAttributes;
  relationships?: {
    top_pools?: { data?: JsonApiRef[] | null };
  };
}

/** GET /onchain/networks/solana/tokens/{mint}?include=top_pools */
export interface RawTokenResponse {
  data?: RawToken;
  included?: RawIncluded[];
}

/** GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools */
export interface RawTokensMultiResponse {
  data?: RawToken[];
  included?: RawIncluded[];
}

export interface RawTokenInfoAttributes {
  address?: string;
  name?: string | null;
  symbol?: string | null;
  /** "missing.png" when the token has no image. */
  image_url?: string | null;
  decimals?: number | null;
  coingecko_coin_id?: string | null;
  description?: string | null;
  websites?: string[] | null;
  twitter_handle?: string | null;
  telegram_handle?: string | null;
  gt_score?: NumLike;
  gt_score_details?: Partial<Record<"pool" | "transaction" | "creation" | "info" | "holders", NumLike>> | null;
  gt_verified?: boolean | null;
  categories?: string[] | null;
  holders?: {
    count?: NumLike;
    distribution_percentage?: Partial<Record<"top_10" | "11_20" | "21_40" | "rest", NumLike>> | null;
    last_updated?: string | null;
  } | null;
  /** "yes" | "no" | null */
  mint_authority?: string | null;
  /** "yes" | "no" | null */
  freeze_authority?: string | null;
  /** Always "unknown" on Solana in testing; we do not use it. */
  is_honeypot?: string | boolean | null;
  is_nsfw?: boolean | null;
  developer_address?: string | null;
  developer_holding_percentage?: NumLike;
  launchpad_details?: RawLaunchpadDetails | null;
}

/** GET /onchain/networks/solana/tokens/{mint}/info */
export interface RawTokenInfoResponse {
  data?: {
    id: string;
    type: "token";
    attributes: RawTokenInfoAttributes;
  };
}

export interface RawTopHolder {
  rank?: number | null;
  address?: string | null;
  label?: string | null;
  amount?: NumLike;
  percentage?: NumLike;
  value?: NumLike;
}

/** GET /onchain/networks/solana/tokens/{mint}/top_holders (Analyst plan and up) */
export interface RawTopHoldersResponse {
  data?: {
    type?: string;
    attributes?: {
      last_updated_at?: string | null;
      holders?: RawTopHolder[] | null;
    };
  };
}

export interface RawNonCirculatingWallet {
  address?: string | null;
  /** Coingecko's own label, e.g. "Foundation wallet", "Team", "Vesting Vault". Often null. */
  label?: string | null;
  balance?: NumLike;
  percentage_of_total_supply?: NumLike;
  /** true = Coingecko considers the latest balance update unreliable. */
  anomaly?: boolean | null;
  last_updated?: string | null;
}

/**
 * GET /coins/{id}/supply_breakdown (Analyst plan and up). Coins without a
 * breakdown answer 200 with an empty wallet list and null supply numbers.
 */
export interface RawSupplyBreakdown {
  id?: string;
  supply_data?: {
    total_supply?: NumLike;
    circulating_supply?: NumLike;
    outstanding_supply?: NumLike;
    non_circulating_supply?: NumLike;
    last_updated?: string | null;
  } | null;
  non_circulating_wallets?: RawNonCirculatingWallet[] | null;
}

/** One row of GET /coins/list?include_platform=true */
export interface RawCoinListEntry {
  id: string;
  symbol: string;
  name: string;
  platforms?: Record<string, string | null> | null;
}

/** GET /coins/{id} (Coingecko side: plain JSON with real numbers) */
export interface RawCoin {
  id: string;
  symbol?: string | null;
  name?: string | null;
  image?: { thumb?: string | null; small?: string | null; large?: string | null } | null;
  web_slug?: string | null;
  asset_platform_id?: string | null;
  platforms?: Record<string, string | null> | null;
  categories?: (string | null)[] | null;
  public_notice?: string | null;
  additional_notices?: (string | null)[] | null;
  description?: { en?: string | null } | null;
  /** true when /coins/{id}/supply_breakdown has data for this coin. */
  has_supply_breakdown?: boolean | null;
  market_cap_rank?: number | null;
  market_data?: {
    current_price?: { usd?: number | null } | null;
    market_cap?: { usd?: number | null } | null;
    fully_diluted_valuation?: { usd?: number | null } | null;
    total_volume?: { usd?: number | null } | null;
    circulating_supply?: number | null;
    total_supply?: number | null;
    price_change_percentage_24h?: number | null;
    price_change_percentage_7d?: number | null;
    price_change_percentage_30d?: number | null;
    last_updated?: string | null;
  } | null;
  last_updated?: string | null;
}

/**
 * GET /onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe} (Analyst plan and up)
 * and GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}.
 * Rows are [unix_seconds, open, high, low, close, volume_usd], newest first.
 */
export interface RawOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: Array<[number, number, number, number, number, number]> | null;
    };
  };
  meta?: {
    base?: { name?: string | null; symbol?: string | null; address?: string | null; coingecko_coin_id?: string | null } | null;
    quote?: { name?: string | null; symbol?: string | null; address?: string | null; coingecko_coin_id?: string | null } | null;
  };
}

/** One row of GET /coins/markets (Coingecko-listed coins; plain JSON numbers). */
export interface RawMarketCoin {
  id: string;
  symbol?: string | null;
  name?: string | null;
  /** The coin's picture (https). */
  image?: string | null;
  current_price?: number | null;
  market_cap?: number | null;
  market_cap_rank?: number | null;
  total_volume?: number | null;
  price_change_percentage_24h?: number | null;
  price_change_percentage_24h_in_currency?: number | null;
  price_change_percentage_7d_in_currency?: number | null;
  last_updated?: string | null;
}

/**
 * GET /simple/price?ids=…&vs_currencies=… : `{ "solana": { "usd": 55.82, "eur": 51.90, "last_updated_at": 1796500414 } }`.
 * Used to turn dollars or euros into SOL or USDC.
 */
export type RawSimplePrice = Record<string, Partial<Record<string, number | null>> | undefined>;

/** One holding in GET /onchain/wallets/{address}/balances. Numbers arrive as strings. */
export interface RawWalletBalance {
  network?: string | null;
  /** Mint address. Native SOL is listed under 11111111111111111111111111111111. */
  address?: string | null;
  token_type?: string | null;
  name?: string | null;
  symbol?: string | null;
  decimals?: number | null;
  coingecko_coin_id?: string | null;
  balance_raw?: NumLike;
  balance?: NumLike;
  price_usd?: NumLike;
  /** Null when the token could not be valued. */
  value_usd?: NumLike;
  h24_price_change_percentage?: NumLike;
  total_reserve_in_usd?: NumLike;
}

/** GET /onchain/wallets/{address}/balances?networks=solana (Analyst plan and up): the 50 largest holdings by value, priced. */
export interface RawWalletBalancesResponse {
  data?: {
    attributes?: {
      wallet_address?: string | null;
      total_value_usd?: NumLike;
      /** Every token the wallet holds, including the ones past the 50 listed. */
      total_holdings?: number | null;
      networks?: Array<{ network?: string | null; value_usd?: NumLike; holdings?: number | null; last_updated_at?: string | null }> | null;
      balances?: RawWalletBalance[] | null;
    };
  };
}

/**
 * GET /onchain/networks/solana/tokens/{mint}/holders_chart?days=30 (Analyst plan and up, beta).
 * Rows are [ISO time, holder count], oldest first; some days can be missing.
 */
export interface RawHoldersChartResponse {
  data?: {
    attributes?: {
      token_holders_list?: Array<[string, number | null]> | null;
    };
  };
}

/** One swap in the token-trades and wallet-trades endpoints. Numbers arrive as strings. */
export interface RawTrade {
  id?: string;
  type?: string;
  attributes?: {
    pool_address?: string | null;
    pool_dex?: string | null;
    block_timestamp?: string | null;
    tx_hash?: string | null;
    tx_from_address?: string | null;
    /** From the pool's point of view. Read the direction from the two token addresses instead. */
    kind?: string | null;
    from_token_address?: string | null;
    to_token_address?: string | null;
    from_token_amount?: NumLike;
    to_token_amount?: NumLike;
    volume_in_usd?: NumLike;
    is_anomalous?: boolean | null;
  };
}

/**
 * GET /onchain/networks/solana/tokens/{mint}/trades and
 * GET /onchain/networks/solana/wallets/{address}/trades (Analyst plan and up). Newest first.
 */
export interface RawTradesResponse {
  data?: RawTrade[] | null;
  meta?: { next_cursor?: string | null } | null;
}

export interface RawTopTrader {
  address?: string | null;
  name?: string | null;
  label?: string | null;
  realized_pnl_usd?: NumLike;
  /** Null when the wallet no longer holds the token (or it cannot be valued). */
  unrealized_pnl_usd?: NumLike;
  token_balance?: NumLike;
  average_buy_price_usd?: NumLike;
  average_sell_price_usd?: NumLike;
  total_buy_count?: number | null;
  total_sell_count?: number | null;
  total_buy_usd?: NumLike;
  total_sell_usd?: NumLike;
}

/** GET /onchain/networks/solana/tokens/{mint}/top_traders (Analyst plan and up, beta). */
export interface RawTopTradersResponse {
  data?: {
    attributes?: { traders?: RawTopTrader[] | null };
  };
}

export interface RawWalletTokenPnl {
  network?: string | null;
  /** Mint address. */
  address?: string | null;
  name?: string | null;
  symbol?: string | null;
  realized_pnl_usd?: NumLike;
  /** Follows swaps only, so it is wrong for wallets that also send tokens out. Not used. */
  unrealized_pnl_usd?: NumLike;
  average_buy_price_usd?: NumLike;
  average_sell_price_usd?: NumLike;
  total_buy_count?: number | null;
  total_sell_count?: number | null;
  total_buy_usd?: NumLike;
  total_sell_usd?: NumLike;
}

/** GET /onchain/wallets/{address}/pnl?networks=solana (Analyst plan and up): profit and loss from the wallet's swaps, per token. */
export interface RawWalletPnlResponse {
  data?: {
    attributes?: {
      wallet_address?: string | null;
      total_realized_pnl_usd?: NumLike;
      total_unrealized_pnl_usd?: NumLike;
      /** Every token the wallet has traded, including the ones past this page. */
      total_tokens?: number | null;
      token_stats?: RawWalletTokenPnl[] | null;
    };
  };
}

/** One article in GET /news (Analyst plan and up). */
export interface RawNewsItem {
  title?: string | null;
  url?: string | null;
  posted_at?: string | null;
  type?: string | null;
  source_name?: string | null;
  related_coin_ids?: string[] | null;
}

/** One entry in GET /insights (Analyst plan and up): a short summary of an event, written by Coingecko. */
export interface RawInsight {
  title?: string | null;
  description?: string | null;
  posted_at?: string | null;
  related_coin_ids?: string[] | null;
}

/** GET /global: the whole crypto market in a few numbers. */
export interface RawGlobalResponse {
  data?: {
    total_market_cap?: Partial<Record<string, number | null>> | null;
    total_volume?: Partial<Record<string, number | null>> | null;
    market_cap_percentage?: Partial<Record<string, number | null>> | null;
    market_cap_change_percentage_24h_usd?: number | null;
    updated_at?: number | null;
    fear_and_greed_index?: { value?: number | null; sentiment?: string | null } | null;
  };
}

/** GET /global/fear_and_greed_chart?days=N (Analyst plan and up). Rows are [unix ms, value 0-100, sentiment], oldest first. */
export interface RawFearGreedChart {
  fear_and_greed?: Array<[number, number, string]> | null;
}

/** GET /key: the plan behind the API key and how much of the month's allowance is used. */
export interface RawKeyUsage {
  plan?: string | null;
  rate_limit_request_per_minute?: number | null;
  monthly_call_credit?: number | null;
  current_total_monthly_calls?: number | null;
  current_remaining_monthly_calls?: number | null;
}
