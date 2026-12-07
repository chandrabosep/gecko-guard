import {
  emptyFacts,
  type HolderTrend,
  type LaunchpadFacts,
  type NonCirculatingHolders,
  type PoolFacts,
  type TokenFacts,
  type TradeFacts,
  type TriState,
} from "../types.js";
import type {
  NumLike,
  RawCoin,
  RawHoldersChartResponse,
  RawIncluded,
  RawIncludedToken,
  RawLaunchpadDetails,
  RawPool,
  RawPoolListResponse,
  RawSupplyBreakdown,
  RawToken,
  RawTokenInfoResponse,
  RawTokensMultiResponse,
  RawTopHoldersResponse,
} from "./types.js";

/**
 * Raw Coingecko responses -> TokenFacts. Pure functions, no I/O.
 * Rule: a value is copied or it is null. Nothing is estimated here.
 */

const NETWORK_PREFIX = "solana_";

/** Parse a number that may arrive as a string with dozens of decimals, or as null. */
export function num(value: NumLike): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** "yes"/"no" from the API; anything else (null on small tokens) is "unknown". */
export function tri(value: string | null | undefined): TriState {
  const v = value?.trim().toLowerCase();
  return v === "yes" ? "yes" : v === "no" ? "no" : "unknown";
}

/** Coingecko notices are HTML strings. Keep the words and link targets, drop the tags. */
export function stripHtml(html: string | null | undefined): string | null {
  if (!html) return null;
  const text = html
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const words = label.replace(/<[^>]*>/g, "").trim();
      return !words || words === href ? href : `${words} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text === "" ? null : text;
}

function isoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function mintFromRef(id: string | undefined): string | null {
  if (!id) return null;
  return id.startsWith(NETWORK_PREFIX) ? id.slice(NETWORK_PREFIX.length) : id;
}

function launchpad(raw: RawLaunchpadDetails | null | undefined): LaunchpadFacts | null {
  if (!raw) return null;
  return {
    completed: typeof raw.completed === "boolean" ? raw.completed : null,
    graduationPct: num(raw.graduation_percentage),
    completedAt: isoOrNull(raw.completed_at),
  };
}

/**
 * Pool object -> PoolFacts from the point of view of `mint`.
 * Pool buys/sells describe the BASE token, so they are swapped when our
 * token sits on the quote side (e.g. "GROYPER / PEPE").
 */
export function poolFacts(raw: RawPool, mint: string): PoolFacts {
  const a = raw.attributes;
  const tx = a.transactions?.h24 ?? null;
  const isQuoteSide = mintFromRef(raw.relationships?.quote_token?.data?.id) === mint;
  const buys = typeof tx?.buys === "number" ? tx.buys : null;
  const sells = typeof tx?.sells === "number" ? tx.sells : null;
  const buyers = typeof tx?.buyers === "number" ? tx.buyers : null;
  const sellers = typeof tx?.sellers === "number" ? tx.sellers : null;
  const traders = typeof tx?.unique_traders === "number" ? tx.unique_traders : null;
  return {
    address: a.address ?? mintFromRef(raw.id) ?? raw.id,
    name: a.name ?? null,
    dex: raw.relationships?.dex?.data?.id ?? null,
    createdAt: isoOrNull(a.pool_created_at),
    reserveUsd: num(a.reserve_in_usd),
    volume24hUsd: num(a.volume_usd?.h24),
    // Price change is of the base token; it is not meaningful for our token on the quote side.
    priceChange24hPct: isQuoteSide ? null : num(a.price_change_percentage?.h24),
    buys24h: isQuoteSide ? sells : buys,
    sells24h: isQuoteSide ? buys : sells,
    buyers24h: isQuoteSide ? sellers : buyers,
    sellers24h: isQuoteSide ? buyers : sellers,
    uniqueTraders24h: traders,
  };
}

function isPool(item: RawIncluded): item is RawPool {
  return item.type === "pool";
}

function isToken(item: RawIncluded): item is RawIncludedToken {
  return item.type === "token";
}

export function sumTrades(pools: PoolFacts[]): TradeFacts | null {
  const counted = pools.filter((p) => p.buys24h !== null && p.sells24h !== null);
  if (counted.length === 0) return null;
  const allHaveTraders = counted.every((p) => p.buyers24h !== null && p.sellers24h !== null);
  // The API sends `unique_traders: null` for a pool with 0 buys and 0 sells. No trades means
  // no traders, so such a pool adds 0. A pool with trades and no count leaves the sum unknown.
  const tradersIn = (p: PoolFacts) => p.uniqueTraders24h ?? (p.buys24h === 0 && p.sells24h === 0 ? 0 : null);
  const allHaveUnique = counted.every((p) => tradersIn(p) !== null);
  const allHaveVolume = counted.every((p) => p.volume24hUsd !== null);
  return {
    buys24h: counted.reduce((sum, p) => sum + (p.buys24h ?? 0), 0),
    sells24h: counted.reduce((sum, p) => sum + (p.sells24h ?? 0), 0),
    buyers24h: allHaveTraders ? counted.reduce((sum, p) => sum + (p.buyers24h ?? 0), 0) : null,
    sellers24h: allHaveTraders ? counted.reduce((sum, p) => sum + (p.sellers24h ?? 0), 0) : null,
    uniqueTraders24h: allHaveUnique ? counted.reduce((sum, p) => sum + (tradersIn(p) ?? 0), 0) : null,
    volume24hUsd: allHaveVolume ? counted.reduce((sum, p) => sum + (p.volume24hUsd ?? 0), 0) : null,
    poolsCounted: counted.length,
  };
}

export function oldestPoolDate(pools: PoolFacts[]): string | null {
  let oldest: string | null = null;
  for (const pool of pools) {
    if (!pool.createdAt) continue;
    if (oldest === null || Date.parse(pool.createdAt) < Date.parse(oldest)) oldest = pool.createdAt;
  }
  return oldest;
}

/**
 * Addresses Coingecko's supply breakdown lists as non-circulating, with its
 * label for each (null when it gives none). Rows flagged `anomaly` are left
 * out: Coingecko marks those balances as unreliable, so we don't lean on them.
 */
export function nonCirculatingWallets(res: RawSupplyBreakdown | null | undefined): Map<string, string | null> {
  const wallets = new Map<string, string | null>();
  for (const w of res?.non_circulating_wallets ?? []) {
    if (!w.address || w.anomaly !== false) continue;
    wallets.set(w.address, w.label?.trim() || null);
  }
  return wallets;
}

export interface Top10Summary {
  /** Share of supply held by the 10 biggest wallets that are left after the exclusions. */
  pct: number;
  /** Excluded because Coingecko lists the wallet as non-circulating. Null when none matched. */
  nonCirculating: NonCirculatingHolders | null;
}

/**
 * Top-10 share from the top_holders endpoint, leaving out two kinds of rows:
 *
 *  - liquidity-pool accounts (the endpoint's own label "LP")
 *  - wallets whose ADDRESS is in Coingecko's supply breakdown as non-circulating
 *
 * A wallet is only left out when the API names it. The endpoint's other labels
 * ("Wallet 3", "1", "2" in live data) say nothing about who owns a wallet, so
 * those rows are counted like any other.
 * Returns null when the list is empty or unparsable.
 */
export function summarizeTopHolders(
  res: RawTopHoldersResponse | null | undefined,
  breakdown?: RawSupplyBreakdown | null,
): Top10Summary | null {
  const holders = res?.data?.attributes?.holders;
  if (!Array.isArray(holders) || holders.length === 0) return null;
  const nonCirculating = nonCirculatingWallets(breakdown);
  const shares: number[] = [];
  const labels: string[] = [];
  let excludedCount = 0;
  let excludedPct = 0;
  for (const h of holders) {
    if (h.label && /\bLP\b/i.test(h.label)) continue;
    const pct = num(h.percentage);
    if (pct === null) return null;
    if (h.address && nonCirculating.has(h.address)) {
      excludedCount++;
      excludedPct += pct;
      const label = nonCirculating.get(h.address);
      if (label && !labels.includes(label)) labels.push(label);
      continue;
    }
    shares.push(pct);
  }
  if (shares.length === 0 && excludedCount === 0) return null;
  shares.sort((a, b) => b - a);
  const round = (value: number) => Math.min(100, Math.round(value * 10_000) / 10_000);
  return {
    pct: round(shares.slice(0, 10).reduce((sum, p) => sum + p, 0)),
    nonCirculating: excludedCount > 0 ? { count: excludedCount, pct: round(excludedPct), labels } : null,
  };
}

/** Top-10 share with liquidity-pool accounts (label "LP") removed. Null when the list is empty or unparsable. */
export function top10ExcludingLp(res: RawTopHoldersResponse | null | undefined): number | null {
  return summarizeTopHolders(res)?.pct ?? null;
}

/** Pools attached to a token-data response, in the API's "top pools" order. */
export function topPoolsOf(token: RawToken, included: RawIncluded[] | undefined): RawPool[] {
  const byId = new Map<string, RawPool>();
  for (const item of included ?? []) if (isPool(item)) byId.set(item.id, item);
  const pools: RawPool[] = [];
  for (const ref of token.relationships?.top_pools?.data ?? []) {
    const pool = byId.get(ref.id);
    if (pool) pools.push(pool);
  }
  return pools;
}

export interface MultiTokenEntry {
  mint: string;
  token: RawToken;
  topPools: RawPool[];
}

export function entriesFromMulti(res: RawTokensMultiResponse): MultiTokenEntry[] {
  const entries: MultiTokenEntry[] = [];
  for (const token of res.data ?? []) {
    const mint = token.attributes.address ?? mintFromRef(token.id);
    if (!mint) continue;
    entries.push({ mint, token, topPools: topPoolsOf(token, res.included) });
  }
  return entries;
}

export interface SearchToken {
  mint: string;
  name: string | null;
  symbol: string | null;
  coingeckoCoinId: string | null;
  imageUrl?: string | null;
}

/**
 * Pool search returns pools. Walk them, resolve base and quote tokens against
 * `included`, and return each distinct token once (in first-seen order).
 */
export function tokensFromPoolSearch(res: RawPoolListResponse): SearchToken[] {
  const tokensById = new Map<string, RawIncludedToken>();
  for (const item of res.included ?? []) if (isToken(item)) tokensById.set(item.id, item);

  const seen = new Set<string>();
  const out: SearchToken[] = [];
  for (const pool of res.data ?? []) {
    for (const ref of [pool.relationships?.base_token?.data, pool.relationships?.quote_token?.data]) {
      if (!ref) continue;
      const token = tokensById.get(ref.id);
      const mint = token?.attributes.address ?? mintFromRef(ref.id);
      if (!mint || seen.has(mint)) continue;
      seen.add(mint);
      out.push({
        mint,
        name: token?.attributes.name ?? null,
        symbol: token?.attributes.symbol ?? null,
        coingeckoCoinId: token?.attributes.coingecko_coin_id ?? null,
      });
    }
  }
  return out;
}

/**
 * The base token of each pool in a pool list (trending_pools), once each, in
 * the list's order. The quote side (SOL, USDC) is what it trades against, not
 * what is trending, so it is left out.
 */
export function baseTokensOfPools(res: RawPoolListResponse): SearchToken[] {
  const tokensById = new Map<string, RawIncludedToken>();
  for (const item of res.included ?? []) if (isToken(item)) tokensById.set(item.id, item);

  const seen = new Set<string>();
  const out: SearchToken[] = [];
  for (const pool of res.data ?? []) {
    const ref = pool.relationships?.base_token?.data;
    if (!ref) continue;
    const token = tokensById.get(ref.id);
    const mint = token?.attributes.address ?? mintFromRef(ref.id);
    if (!mint || seen.has(mint)) continue;
    seen.add(mint);
    out.push({
      mint,
      name: token?.attributes.name ?? null,
      symbol: token?.attributes.symbol ?? null,
      coingeckoCoinId: token?.attributes.coingecko_coin_id ?? null,
      imageUrl: token?.attributes.image_url ?? null,
    });
  }
  return out;
}

export interface FactSources {
  mint: string;
  /** tokens/{mint}/info */
  info?: RawTokenInfoResponse | null;
  /** Token object from tokens/{mint} or tokens/multi. */
  token?: RawToken | null;
  /** Pools that came with the token object (`include=top_pools`). */
  topPools?: RawPool[];
  /** tokens/{mint}/pools */
  poolList?: RawPoolListResponse | null;
  /** coins/{id} */
  coin?: RawCoin | null;
  /** tokens/{mint}/top_holders */
  topHolders?: RawTopHoldersResponse | null;
  /** coins/{id}/supply_breakdown */
  supplyBreakdown?: RawSupplyBreakdown | null;
  /** tokens/{mint}/holders_chart */
  holdersChart?: RawHoldersChartResponse | null;
  fetchedAt?: Date;
  dataGaps?: string[];
}

const DAY_MS = 86_400_000;
const STEP_MIN_CHANGE_PCT = 5;
const STEP_SHARE = 0.8;

/**
 * Change in the holder count over the last 7 and 30 days, read off the daily
 * holder chart. The chart skips days, so "7 days ago" is the point nearest to
 * it, and only if that point is 5 to 9 days back (25 to 31 for 30 days).
 * Null when the chart is empty or has neither point.
 *
 * The chart is in beta and gets recounted: on 2 Dec 2026 ORCA's count fell
 * 10.5% from one day to the next and JUP and TRUMP stepped down the same day,
 * with flat lines on both sides. That is the data being corrected, not people
 * leaving. So a change of 5% or more that happened almost entirely between two
 * neighbouring points is treated as unknown instead of reported.
 */

export function holderTrendOf(res: RawHoldersChartResponse | null | undefined): HolderTrend | null {
  const points = (res?.data?.attributes?.token_holders_list ?? [])
    .filter((row): row is [string, number] => Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "number" && Number.isFinite(row[1]) && row[1] >= 0)
    .map(([at, count]) => ({ at: Date.parse(at), count }))
    .filter((p) => Number.isFinite(p.at))
    .sort((a, b) => a.at - b.at);
  const latest = points.at(-1);
  if (!latest) return null;
  const changeOver = (days: number, minDays: number, maxDays: number): number | null => {
    const target = latest.at - days * DAY_MS;
    let best: (typeof points)[number] | null = null;
    for (const p of points) {
      const back = (latest.at - p.at) / DAY_MS;
      if (back < minDays || back > maxDays) continue;
      if (best === null || Math.abs(p.at - target) < Math.abs(best.at - target)) best = p;
    }
    if (best === null || best.count <= 0) return null;
    const net = latest.count - best.count;
    const pct = (net / best.count) * 100;
    if (Math.abs(pct) >= STEP_MIN_CHANGE_PCT) {
      const window = points.filter((p) => p.at >= best.at);
      const biggestStep = window.slice(1).reduce((max, p, i) => {
        const step = p.count - (window[i]?.count ?? p.count);
        return Math.sign(step) === Math.sign(net) && Math.abs(step) > Math.abs(max) ? step : max;
      }, 0);
      if (Math.abs(biggestStep) >= Math.abs(net) * STEP_SHARE) return null;
    }
    return pct;
  };
  const change7dPct = changeOver(7, 5, 9);
  const change30dPct = changeOver(30, 25, 31);
  if (change7dPct === null && change30dPct === null) return null;
  return { latestCount: latest.count, latestAt: new Date(latest.at).toISOString(), change7dPct, change30dPct };
}

export function buildTokenFacts(src: FactSources): TokenFacts {
  const facts = emptyFacts(src.mint, (src.fetchedAt ?? new Date()).toISOString());
  facts.dataGaps = [...(src.dataGaps ?? [])];

  const info = src.info?.data?.attributes ?? null;
  const token = src.token?.attributes ?? null;
  const coin = src.coin ?? null;

  // Identity. Onchain names are self-reported; prefer Coingecko's reviewed name when listed.
  facts.name = coin?.name ?? token?.name ?? info?.name ?? null;
  facts.symbol = coin?.symbol ? coin.symbol.toUpperCase() : (token?.symbol ?? info?.symbol ?? null);
  facts.imageUrl = coin?.image?.large ?? coin?.image?.small ?? token?.image_url ?? info?.image_url ?? null;

  // Listing. `coingecko_coin_id` is on every onchain token object; null means not listed.
  if (token || info) {
    const coinId = token?.coingecko_coin_id ?? info?.coingecko_coin_id ?? null;
    facts.coingeckoCoinId = coinId;
    facts.coingeckoListed = coinId !== null;
  } else if (coin) {
    facts.coingeckoCoinId = coin.id;
    facts.coingeckoListed = true;
  }

  if (coin) {
    facts.marketCapRank = typeof coin.market_cap_rank === "number" ? coin.market_cap_rank : null;
    facts.publicNotice = stripHtml(coin.public_notice);
    facts.additionalNotices = (coin.additional_notices ?? [])
      .map((n) => stripHtml(n))
      .filter((n): n is string => n !== null);
    facts.categories = (coin.categories ?? []).filter((c): c is string => typeof c === "string");
    facts.description = stripHtml(coin.description?.en);
    facts.circulatingSupply = num(coin.market_data?.circulating_supply);
    facts.totalSupply = num(coin.market_data?.total_supply);
  }

  // Market data (onchain).
  if (token) {
    facts.priceUsd = num(token.price_usd);
    facts.fdvUsd = num(token.fdv_usd);
    facts.marketCapUsd = num(token.market_cap_usd);
    facts.liquidityUsd = num(token.total_reserve_in_usd);
    facts.volume24hUsd = num(token.volume_usd?.h24);
  }
  facts.priceUsd ??= num(coin?.market_data?.current_price?.usd);
  facts.marketCapUsd ??= num(coin?.market_data?.market_cap?.usd);

  // Security (token info).
  if (info) {
    facts.mintAuthority = tri(info.mint_authority);
    facts.freezeAuthority = tri(info.freeze_authority);
    facts.holderCount = num(info.holders?.count);
    facts.top10HolderPct = num(info.holders?.distribution_percentage?.top_10);
    facts.top10Source = facts.top10HolderPct === null ? null : "token_info";
    facts.devHoldingPct = num(info.developer_holding_percentage);
    facts.gtScore = num(info.gt_score);
    facts.gtVerified = typeof info.gt_verified === "boolean" ? info.gt_verified : null;
  }
  facts.launchpad = launchpad(info?.launchpad_details ?? token?.launchpad_details);
  const trend = holderTrendOf(src.holdersChart);
  if (trend !== null) facts.holderTrend = trend;

  // Analyst plan: the top-10 share from the holder list replaces the cruder number.
  // Pool accounts are removed, and so are wallets Coingecko names as non-circulating.
  const top10 = summarizeTopHolders(src.topHolders, src.supplyBreakdown);
  if (top10 !== null) {
    facts.top10HolderPct = top10.pct;
    facts.top10Source = "top_holders_ex_lp";
    facts.nonCirculatingHolders = top10.nonCirculating;
  }

  // Pools: top pools first (API order), then the rest of the pool list.
  const pools: PoolFacts[] = [];
  const seen = new Set<string>();
  for (const raw of [...(src.topPools ?? []), ...(src.poolList?.data ?? [])]) {
    const pool = poolFacts(raw, src.mint);
    if (seen.has(pool.address)) continue;
    seen.add(pool.address);
    pools.push(pool);
  }
  facts.pools = pools;
  facts.oldestPoolCreatedAt = oldestPoolDate(pools);
  facts.trades24h = sumTrades(pools);

  // 24h price change: Coingecko's cross-exchange number when listed, else the top pool's.
  const cgChange = num(coin?.market_data?.price_change_percentage_24h);
  if (cgChange !== null) {
    facts.priceChange24hPct = cgChange;
    facts.priceChangeSource = "coingecko_market_data";
  } else {
    const topPoolChange = pools[0]?.priceChange24hPct ?? null;
    if (topPoolChange !== null) {
      facts.priceChange24hPct = topPoolChange;
      facts.priceChangeSource = "top_pool";
    }
  }

  return facts;
}
