import { TtlCache } from "./cache.js";
import type {
  CoinGeckoPlan,
  RawCoin,
  RawCoinListEntry,
  RawFearGreedChart,
  RawGlobalResponse,
  RawHoldersChartResponse,
  RawInsight,
  RawKeyUsage,
  RawMarketCoin,
  RawNewsItem,
  RawOhlcvResponse,
  RawPoolListResponse,
  RawSimplePrice,
  RawSupplyBreakdown,
  RawTokenInfoResponse,
  RawTokenResponse,
  RawTokensMultiResponse,
  RawTopHoldersResponse,
  RawTopTradersResponse,
  RawTradesResponse,
  RawWalletBalancesResponse,
  RawWalletPnlResponse,
} from "./types.js";

/**
 * Typed Coingecko REST client.
 *
 * Host and auth header are picked from the plan, because key type and host
 * must match (a Pro key on the Demo host is error 10010, the reverse 10011):
 *
 *   demo -> https://api.coingecko.com/api/v3      + x-cg-demo-api-key
 *   pro  -> https://pro-api.coingecko.com/api/v3  + x-cg-pro-api-key
 *
 * Adds: per-request timeout, a small in-memory TTL cache, in-flight request
 * de-duplication, and backoff on 429 (failed calls still count toward the
 * per-minute limit, so we retry only a few times).
 */

export const COINGECKO_HOSTS: Record<CoinGeckoPlan, { baseUrl: string; keyHeader: string }> = {
  demo: { baseUrl: "https://api.coingecko.com/api/v3", keyHeader: "x-cg-demo-api-key" },
  pro: { baseUrl: "https://pro-api.coingecko.com/api/v3", keyHeader: "x-cg-pro-api-key" },
};

/** Max mints per tokens/multi call, per plan. */
export const MULTI_TOKEN_LIMIT: Record<CoinGeckoPlan, number> = { demo: 30, pro: 50 };

export const SOLANA_NETWORK = "solana";

export type CoinGeckoErrorKind =
  | "auth" // 401/403: key missing, invalid, or wrong host for the key
  | "plan" // endpoint not available on this plan (error 10005)
  | "rate_limit" // 429 after retries
  | "not_found" // 404
  | "bad_request" // other 4xx
  | "server" // 5xx after retries
  | "timeout"
  | "network"
  | "invalid_response";

export class CoinGeckoError extends Error {
  override readonly name = "CoinGeckoError";
  constructor(
    message: string,
    readonly kind: CoinGeckoErrorKind,
    readonly status?: number,
    readonly code?: number,
  ) {
    super(message);
  }
}

export interface CoinGeckoClientOptions {
  plan: CoinGeckoPlan;
  /** API key. Sent only as a request header, never logged or put in URLs. */
  apiKey?: string | undefined;
  /** Override the base URL (tests). */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries after the first attempt for 429 / 5xx / network errors. */
  maxRetries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  cache?: TtlCache;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { path: string; attempt: number; waitMs: number; reason: string }) => void;
}

export const TTL = {
  search: 60_000,
  tokenMarket: 60_000,
  tokenInfo: 5 * 60_000,
  tokenPools: 5 * 60_000,
  topHolders: 5 * 60_000,
  coin: 5 * 60_000,
  supplyBreakdown: 30 * 60_000,
  trending: 60_000,
  ohlcv: 5 * 60_000,
  markets: 5 * 60_000,
  /** Money conversions for a trade: short, so the rate shown is the rate used. */
  simplePrice: 30_000,
  walletBalances: 20_000,
  /** One point a day, so there is nothing new to fetch for a long while. */
  holdersChart: 30 * 60_000,
  trades: 30_000,
  topTraders: 10 * 60_000,
  walletPnl: 60_000,
  newPools: 60_000,
  news: 10 * 60_000,
  global: 5 * 60_000,
  fearGreed: 30 * 60_000,
} as const;

/** Filters for the new-token list (pools megafilter). Every one is a floor, to keep out pools nobody can sell into. */
export interface NewPoolsFilter {
  /** Only pools created in the last N hours. */
  maxAgeHours: number;
  minReserveUsd: number;
  minVolume24hUsd: number;
  /** Minimum number of wallets holding the token. */
  minHolders: number;
}

/** How far back the token-trades endpoint looks. */
export type TradesPeriod = "1d" | "7d" | "30d";

/** Candle size for the OHLCV endpoints. */
export type OhlcvTimeframe = "day" | "hour";

interface RequestOptions {
  ttlMs: number;
  timeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class CoinGeckoClient {
  readonly plan: CoinGeckoPlan;
  readonly baseUrl: string;
  private readonly keyHeader: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly maxBackoffMs: number;
  private readonly cache: TtlCache;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onRetry: CoinGeckoClientOptions["onRetry"];
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: CoinGeckoClientOptions) {
    this.plan = options.plan;
    const host = COINGECKO_HOSTS[options.plan];
    this.baseUrl = (options.baseUrl ?? host.baseUrl).replace(/\/+$/, "");
    this.keyHeader = host.keyHeader;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.backoffBaseMs = options.backoffBaseMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 8_000;
    this.cache = options.cache ?? new TtlCache(500);
    this.sleep = options.sleep ?? defaultSleep;
    this.onRetry = options.onRetry;
  }

  /** Top holders needs the Analyst plan or higher. */
  get supportsTopHolders(): boolean {
    return this.plan === "pro";
  }

  /** Supply breakdown (non-circulating wallets) needs the Analyst plan or higher. */
  get supportsSupplyBreakdown(): boolean {
    return this.plan === "pro";
  }

  get multiTokenLimit(): number {
    return MULTI_TOKEN_LIMIT[this.plan];
  }

  // ---------------------------------------------------------------- endpoints

  /**
   * GET /onchain/search/pools — fuzzy search over pools on Solana.
   * Returns POOLS, not tokens; token objects are in `included`.
   */
  searchPools(query: string, page = 1): Promise<RawPoolListResponse> {
    return this.request<RawPoolListResponse>(
      "/onchain/search/pools",
      { query, network: SOLANA_NETWORK, include: "base_token,quote_token,dex", page: String(page) },
      { ttlMs: TTL.search },
    );
  }

  /**
   * GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools
   * Chunks by the plan's address limit. Unknown mints are silently dropped by the API.
   */
  async getTokensMulti(mints: string[]): Promise<RawTokensMultiResponse> {
    const unique = [...new Set(mints)];
    const merged: Required<RawTokensMultiResponse> = { data: [], included: [] };
    for (let i = 0; i < unique.length; i += this.multiTokenLimit) {
      const chunk = unique.slice(i, i + this.multiTokenLimit);
      const res = await this.request<RawTokensMultiResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/tokens/multi/${chunk.map(encodeURIComponent).join(",")}`,
        { include: "top_pools" },
        { ttlMs: TTL.tokenMarket },
      );
      merged.data.push(...(res.data ?? []));
      merged.included.push(...(res.included ?? []));
    }
    return merged;
  }

  /** GET /onchain/networks/solana/tokens/{mint}/info — security + metadata. null if unknown mint. */
  getTokenInfo(mint: string): Promise<RawTokenInfoResponse | null> {
    return this.nullOnNotFound(
      this.request<RawTokenInfoResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/info`,
        {},
        { ttlMs: TTL.tokenInfo },
      ),
    );
  }

  /** GET /onchain/networks/solana/tokens/{mint}?include=top_pools — market data. null if unknown mint. */
  getToken(mint: string): Promise<RawTokenResponse | null> {
    return this.nullOnNotFound(
      this.request<RawTokenResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}`,
        { include: "top_pools" },
        { ttlMs: TTL.tokenMarket },
      ),
    );
  }

  /** GET /onchain/networks/solana/tokens/{mint}/pools — up to 20 pools, used for pool age. */
  getTokenPools(mint: string): Promise<RawPoolListResponse | null> {
    return this.nullOnNotFound(
      this.request<RawPoolListResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/pools`,
        { include: "dex", page: "1" },
        { ttlMs: TTL.tokenPools },
      ),
    );
  }

  /**
   * GET /coins/list?include_platform=true — ~4 MB id map.
   * Not cached here: CoinIndex keeps the parsed index and refreshes it daily.
   */
  getCoinsList(): Promise<RawCoinListEntry[]> {
    return this.request<RawCoinListEntry[]>(
      "/coins/list",
      { include_platform: "true" },
      { ttlMs: 0, timeoutMs: Math.max(this.timeoutMs, 30_000) },
    );
  }

  /** GET /coins/{id} — Coingecko-reviewed details for a listed coin. null if not found. */
  getCoin(id: string): Promise<RawCoin | null> {
    return this.nullOnNotFound(
      this.request<RawCoin>(
        `/coins/${encodeURIComponent(id)}`,
        { localization: "false", tickers: "false", market_data: "true", sparkline: "false" },
        { ttlMs: TTL.coin },
      ),
    );
  }

  /**
   * GET /onchain/networks/solana/tokens/{mint}/top_holders — Analyst plan and up.
   * Returns null without calling the API on the Demo plan, and null if the API
   * says the endpoint is not on our plan, so callers degrade cleanly.
   */
  async getTopHolders(mint: string, holders = 40): Promise<RawTopHoldersResponse | null> {
    if (!this.supportsTopHolders) return null;
    try {
      return await this.request<RawTopHoldersResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/top_holders`,
        { holders: String(holders) },
        { ttlMs: TTL.topHolders },
      );
    } catch (err) {
      if (err instanceof CoinGeckoError && (err.kind === "plan" || err.kind === "not_found")) return null;
      throw err;
    }
  }

  /**
   * GET /coins/{id}/supply_breakdown — Analyst plan and up. The wallets
   * Coingecko counts as non-circulating (team, treasury, vesting...), with its
   * labels. Coins without a breakdown answer 200 with an empty list.
   * Returns null without calling the API on the Demo plan, and null if the
   * API says the endpoint is not on our plan or the coin is unknown.
   */
  async getSupplyBreakdown(coinId: string): Promise<RawSupplyBreakdown | null> {
    if (!this.supportsSupplyBreakdown) return null;
    try {
      return await this.request<RawSupplyBreakdown>(
        `/coins/${encodeURIComponent(coinId)}/supply_breakdown`,
        {},
        { ttlMs: TTL.supplyBreakdown },
      );
    } catch (err) {
      if (err instanceof CoinGeckoError && (err.kind === "plan" || err.kind === "not_found")) return null;
      throw err;
    }
  }

  /**
   * GET /onchain/networks/solana/trending_pools — the pools GeckoTerminal ranks
   * as trending on Solana right now (20 per page). Pools, not tokens; token
   * objects are in `included`. "Trending" measures attention, not safety.
   */
  getTrendingPools(duration: "5m" | "1h" | "6h" | "24h" = "24h"): Promise<RawPoolListResponse> {
    return this.request<RawPoolListResponse>(
      `/onchain/networks/${SOLANA_NETWORK}/trending_pools`,
      { include: "base_token,quote_token,dex", duration, page: "1" },
      { ttlMs: TTL.trending },
    );
  }

  /** Token OHLCV (no pool lookup) needs the Analyst plan or higher. */
  get supportsTokenOhlcv(): boolean {
    return this.plan === "pro";
  }

  /**
   * GET /onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe} — candles from the
   * token's most liquid pool, newest first, in USD. Analyst plan and up: returns
   * null without calling the API on the Demo plan, and null when the API says the
   * endpoint is not on our plan or the token is unknown.
   */
  async getTokenOhlcv(mint: string, timeframe: OhlcvTimeframe, limit: number): Promise<RawOhlcvResponse | null> {
    if (!this.supportsTokenOhlcv) return null;
    try {
      return await this.request<RawOhlcvResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/ohlcv/${timeframe}`,
        { currency: "usd", limit: String(limit) },
        { ttlMs: TTL.ohlcv },
      );
    } catch (err) {
      if (err instanceof CoinGeckoError && (err.kind === "plan" || err.kind === "not_found")) return null;
      throw err;
    }
  }

  /**
   * GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe} — candles of one
   * pool, priced for `mint`, newest first, in USD. Works on every plan. null if
   * the pool is unknown.
   */
  getPoolOhlcv(pool: string, mint: string, timeframe: OhlcvTimeframe, limit: number): Promise<RawOhlcvResponse | null> {
    return this.nullOnNotFound(
      this.request<RawOhlcvResponse>(
        `/onchain/networks/${SOLANA_NETWORK}/pools/${encodeURIComponent(pool)}/ohlcv/${timeframe}`,
        { currency: "usd", limit: String(limit), token: mint },
        { ttlMs: TTL.ohlcv },
      ),
    );
  }

  /**
   * GET /coins/markets?category=… — Coingecko-listed coins in a category, largest
   * market cap first, with 24h and 7d price change. One page of up to 250;
   * `page` 2 is the next 250.
   */
  getCoinsMarkets(category: string, perPage = 250, page = 1): Promise<RawMarketCoin[]> {
    return this.request<RawMarketCoin[]>(
      "/coins/markets",
      {
        vs_currency: "usd",
        category,
        order: "market_cap_desc",
        per_page: String(Math.min(250, Math.max(1, perPage))),
        page: String(Math.max(1, Math.floor(page))),
        price_change_percentage: "24h,7d",
      },
      { ttlMs: TTL.markets },
    );
  }

  /**
   * GET /simple/price — Coingecko's price of listed coins in ordinary currencies
   * (`solana` in `usd` and `eur`, say). This is the rate a "$5 of BONK"
   * order is converted at.
   */
  getSimplePrice(ids: string[], vsCurrencies: string[]): Promise<RawSimplePrice> {
    return this.request<RawSimplePrice>(
      "/simple/price",
      {
        ids: [...new Set(ids)].sort().join(","),
        vs_currencies: [...new Set(vsCurrencies.map((c) => c.toLowerCase()))].sort().join(","),
        include_last_updated_at: "true",
      },
      { ttlMs: TTL.simplePrice },
    );
  }

  /** Wallet balances need the Analyst plan or higher. */
  get supportsWalletBalances(): boolean {
    return this.plan === "pro";
  }

  /**
   * GET /onchain/wallets/{address}/balances?networks=solana — a wallet's 50
   * largest Solana holdings by value, already priced. Analyst plan and up:
   * returns null without calling the API on the Demo plan, and null when the
   * API says the endpoint is not on our plan or does not know the wallet.
   */
  async getWalletBalances(address: string): Promise<RawWalletBalancesResponse | null> {
    if (!this.supportsWalletBalances) return null;
    try {
      return await this.request<RawWalletBalancesResponse>(
        `/onchain/wallets/${encodeURIComponent(address)}/balances`,
        { networks: SOLANA_NETWORK },
        { ttlMs: TTL.walletBalances },
      );
    } catch (err) {
      if (err instanceof CoinGeckoError && (err.kind === "plan" || err.kind === "not_found")) return null;
      throw err;
    }
  }

  // ------------------------------------------------- more Analyst endpoints

  /**
   * True on the Analyst plan and up: wallet profit and loss, the holder chart,
   * token and wallet trades, top traders, the pool megafilter, news, insights
   * and the fear and greed history. Each method below returns null without
   * calling the API on the Demo plan, and null when the API says the endpoint
   * is not on our plan or it does not know the token, wallet or coin.
   */
  get supportsAnalystData(): boolean {
    return this.plan === "pro";
  }

  /**
   * GET /onchain/networks/solana/tokens/{mint}/holders_chart — the number of
   * wallets holding the token, one point a day, oldest first (beta).
   */
  getHoldersChart(mint: string, days: 7 | 30 = 30): Promise<RawHoldersChartResponse | null> {
    return this.analyst<RawHoldersChartResponse>(
      `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/holders_chart`,
      { days: String(days) },
      { ttlMs: TTL.holdersChart },
    );
  }

  /**
   * GET /onchain/networks/solana/tokens/{mint}/trades — the token's latest
   * swaps across all its pools, newest first, at most 300, each worth at least
   * `minUsd`. Trades the API marks as anomalous are left out.
   */
  getTokenTrades(mint: string, minUsd: number, period: TradesPeriod = "1d"): Promise<RawTradesResponse | null> {
    return this.analyst<RawTradesResponse>(
      `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/trades`,
      { trading_period: period, per_page: "300", trade_volume_in_usd_greater_than: String(Math.max(0, Math.floor(minUsd))) },
      { ttlMs: TTL.trades },
    );
  }

  /**
   * GET /onchain/networks/solana/tokens/{mint}/top_traders — the wallets that
   * made the most money trading the token, by realized profit (beta; tokens
   * created after 1 Sep 2023, no stablecoins or wrapped SOL).
   */
  getTopTraders(mint: string, traders = 10): Promise<RawTopTradersResponse | null> {
    return this.analyst<RawTopTradersResponse>(
      `/onchain/networks/${SOLANA_NETWORK}/tokens/${encodeURIComponent(mint)}/top_traders`,
      { traders: String(Math.min(50, Math.max(1, Math.floor(traders)))), sort: "realized_pnl_usd_desc", include_address_label: "true" },
      { ttlMs: TTL.topTraders },
    );
  }

  /**
   * GET /onchain/wallets/{address}/pnl?networks=solana — what a wallet made or
   * lost on each token it swapped, with its average buy price. Up to 300
   * tokens, the ones with the most money put in first.
   */
  getWalletPnl(address: string): Promise<RawWalletPnlResponse | null> {
    return this.analyst<RawWalletPnlResponse>(
      `/onchain/wallets/${encodeURIComponent(address)}/pnl`,
      { networks: SOLANA_NETWORK, sort: "total_buy_usd_desc", per_page: "300" },
      { ttlMs: TTL.walletPnl },
    );
  }

  /** GET /onchain/networks/solana/wallets/{address}/trades — a wallet's swaps in the last 7 days, newest first. */
  getWalletTrades(address: string, perPage = 20): Promise<RawTradesResponse | null> {
    return this.analyst<RawTradesResponse>(
      `/onchain/networks/${SOLANA_NETWORK}/wallets/${encodeURIComponent(address)}/trades`,
      { per_page: String(Math.min(300, Math.max(1, Math.floor(perPage)))) },
      { ttlMs: TTL.walletBalances },
    );
  }

  /**
   * GET /onchain/pools/megafilter — Solana pools created in the last N hours
   * that pass the floors in `filter`, most traded first (20 a page). Pools,
   * not tokens; token objects are in `included`. The `no_honeypot` check is
   * not sent: on Solana it returns nothing at all.
   */
  getNewPools(filter: NewPoolsFilter): Promise<RawPoolListResponse | null> {
    return this.analyst<RawPoolListResponse>(
      "/onchain/pools/megafilter",
      {
        networks: SOLANA_NETWORK,
        pool_created_hour_max: String(Math.max(1, Math.floor(filter.maxAgeHours))),
        reserve_in_usd_min: String(Math.max(0, Math.floor(filter.minReserveUsd))),
        h24_volume_usd_min: String(Math.max(0, Math.floor(filter.minVolume24hUsd))),
        holder_count_min: String(Math.max(0, Math.floor(filter.minHolders))),
        sort: "h24_volume_usd_desc",
        include: "base_token,dex",
        page: "1",
      },
      { ttlMs: TTL.newPools },
    );
  }

  /** GET /news?coin_id=… — recent articles about a Coingecko-listed coin, newest first. */
  getCoinNews(coinId: string, perPage = 5): Promise<RawNewsItem[] | null> {
    return this.analyst<RawNewsItem[]>("/news", { coin_id: coinId, per_page: String(perPage) }, { ttlMs: TTL.news });
  }

  /** GET /insights?coin_id=… — Coingecko's own short summaries of what happened to a listed coin, newest first. */
  getCoinInsights(coinId: string, perPage = 5): Promise<RawInsight[] | null> {
    return this.analyst<RawInsight[]>("/insights", { coin_id: coinId, per_page: String(perPage) }, { ttlMs: TTL.news });
  }

  /** GET /global — total market cap, its 24h change, and today's fear and greed index. Works on every plan. */
  getGlobal(): Promise<RawGlobalResponse> {
    return this.request<RawGlobalResponse>("/global", {}, { ttlMs: TTL.global });
  }

  /** GET /global/fear_and_greed_chart?days=N — the fear and greed index day by day, oldest first. */
  getFearAndGreed(days = 30): Promise<RawFearGreedChart | null> {
    return this.analyst<RawFearGreedChart>("/global/fear_and_greed_chart", { days: String(Math.min(365, Math.max(1, Math.floor(days)))) }, { ttlMs: TTL.fearGreed });
  }

  /** GET /key — the plan behind our key and how many of the month's calls are used. Never cached. Basic plan and up. */
  async getKeyUsage(): Promise<RawKeyUsage | null> {
    if (this.plan !== "pro") return null;
    return this.request<RawKeyUsage>("/key", {}, { ttlMs: 0 });
  }

  // ----------------------------------------------------------------- plumbing

  /** An Analyst-plan call: null on the Demo plan, and null when the API says "not on your plan" or "not found". */
  private async analyst<T>(path: string, params: Record<string, string>, options: RequestOptions): Promise<T | null> {
    if (!this.supportsAnalystData) return null;
    try {
      return await this.request<T>(path, params, options);
    } catch (err) {
      if (err instanceof CoinGeckoError && (err.kind === "plan" || err.kind === "not_found")) return null;
      throw err;
    }
  }

  private async nullOnNotFound<T>(promise: Promise<T>): Promise<T | null> {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof CoinGeckoError && err.kind === "not_found") return null;
      throw err;
    }
  }

  private async request<T>(path: string, params: Record<string, string>, options: RequestOptions): Promise<T> {
    const query = new URLSearchParams(Object.entries(params).sort(([a], [b]) => a.localeCompare(b))).toString();
    const key = query ? `${path}?${query}` : path;

    const cached = this.cache.get(key);
    if (cached !== undefined) return cached as T;

    const pending = this.inFlight.get(key);
    if (pending) return pending as Promise<T>;

    const promise = this.fetchWithRetry<T>(key, options.timeoutMs ?? this.timeoutMs)
      .then((value) => {
        this.cache.set(key, value, options.ttlMs);
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async fetchWithRetry<T>(pathAndQuery: string, timeoutMs: number): Promise<T> {
    const url = `${this.baseUrl}${pathAndQuery}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) headers[this.keyHeader] = this.apiKey;

    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < this.maxRetries;
      let response: Response;
      try {
        response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        // One retry for transport problems; more would just make the user wait.
        if (attempt === 0 && this.maxRetries > 0) {
          await this.wait(pathAndQuery, attempt, this.backoffBaseMs, timedOut ? "timeout" : "network");
          continue;
        }
        throw new CoinGeckoError(
          timedOut ? `Coingecko request timed out after ${timeoutMs} ms` : "Could not reach Coingecko",
          timedOut ? "timeout" : "network",
        );
      }

      if (response.ok) {
        try {
          return (await response.json()) as T;
        } catch {
          throw new CoinGeckoError("Coingecko returned a response that is not JSON", "invalid_response", response.status);
        }
      }

      const body = await readErrorBody(response);

      if (response.status === 429) {
        if (canRetry) {
          await this.wait(pathAndQuery, attempt, this.backoffFor(attempt, response.headers.get("retry-after")), "429");
          continue;
        }
        throw new CoinGeckoError("Coingecko rate limit reached", "rate_limit", 429, body.code);
      }

      if (response.status >= 500) {
        if (attempt === 0 && this.maxRetries > 0) {
          await this.wait(pathAndQuery, attempt, this.backoffBaseMs, `http ${response.status}`);
          continue;
        }
        throw new CoinGeckoError(`Coingecko server error (${response.status})`, "server", response.status, body.code);
      }

      throw toClientError(response.status, body);
    }
  }

  private backoffFor(attempt: number, retryAfter: string | null): number {
    const headerSeconds = retryAfter ? Number(retryAfter) : Number.NaN;
    if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
      return Math.min(headerSeconds * 1000, this.maxBackoffMs);
    }
    const exponential = this.backoffBaseMs * 2 ** attempt;
    const jitter = Math.floor(Math.random() * Math.min(250, this.backoffBaseMs));
    return Math.min(exponential + jitter, this.maxBackoffMs);
  }

  private async wait(path: string, attempt: number, waitMs: number, reason: string): Promise<void> {
    this.onRetry?.({ path: path.split("?")[0] ?? path, attempt: attempt + 1, waitMs, reason });
    await this.sleep(waitMs);
  }
}

interface ErrorBody {
  code?: number;
  message?: string;
}

/** Coingecko error bodies come in a few shapes; pull out a code and message if present. */
async function readErrorBody(response: Response): Promise<ErrorBody> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const root = parsed as Record<string, unknown>;
  const candidates: unknown[] = [root, root["status"], root["error"]];
  const nestedError = root["error"];
  if (typeof nestedError === "object" && nestedError !== null) {
    candidates.push((nestedError as Record<string, unknown>)["status"]);
  }
  const out: ErrorBody = {};
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      out.message ??= candidate;
      continue;
    }
    if (typeof candidate !== "object" || candidate === null) continue;
    const obj = candidate as Record<string, unknown>;
    const code = obj["error_code"];
    if (out.code === undefined && typeof code === "number") out.code = code;
    const message = obj["error_message"] ?? obj["message"];
    if (out.message === undefined && typeof message === "string") out.message = message;
  }
  return out;
}

function toClientError(status: number, body: ErrorBody): CoinGeckoError {
  const detail = body.message ? `: ${body.message}` : "";
  // 10005 = endpoint not on your plan. 10010/10011 = key type does not match the host.
  if (body.code === 10005) {
    return new CoinGeckoError(`This Coingecko endpoint is not on your API plan${detail}`, "plan", status, body.code);
  }
  if (body.code === 10010 || body.code === 10011) {
    return new CoinGeckoError(
      "Coingecko key type and host do not match. Check COINGECKO_PLAN (demo or pro) against your key.",
      "auth",
      status,
      body.code,
    );
  }
  if (status === 401 || status === 403) {
    return new CoinGeckoError(`Coingecko rejected the API key${detail}`, "auth", status, body.code);
  }
  if (status === 404) {
    return new CoinGeckoError(`Not found on Coingecko${detail}`, "not_found", status, body.code);
  }
  return new CoinGeckoError(`Coingecko request failed (${status})${detail}`, "bad_request", status, body.code);
}
