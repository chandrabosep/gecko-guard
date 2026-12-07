import type { TokenFacts } from "../types.js";
import { CoinGeckoError, type CoinGeckoClient } from "./client.js";
import { buildTokenFacts, topPoolsOf } from "./normalize.js";
import type { RawCoin, RawHoldersChartResponse, RawSupplyBreakdown, RawTopHoldersResponse } from "./types.js";

export class TokenNotFoundError extends Error {
  override readonly name = "TokenNotFoundError";
  constructor(readonly mint: string) {
    super(`No trading data found on Solana for ${mint}`);
  }
}

/** Errors that mean "our data access is broken", as opposed to "this token has no data". */
function isAccessError(err: unknown): err is CoinGeckoError {
  return err instanceof CoinGeckoError && (err.kind === "auth" || err.kind === "rate_limit");
}

/**
 * "Explain token X" call sequence from docs/research/coingecko.md, section 3(a):
 *
 *   in parallel:  1. tokens/{mint}/info            security, holders, listing
 *                 2. tokens/{mint}?include=top_pools  price, token-side liquidity, volume
 *                 3. tokens/{mint}/pools            up to 20 pools, for pool age and trades
 *   then:         4. coins/{id}                     only if Coingecko-listed: notices, rank, supply
 *                 5. tokens/{mint}/top_holders      only on the Analyst plan
 *                 6. coins/{id}/supply_breakdown    only if listed and on the Analyst plan:
 *                                                   wallets Coingecko counts as non-circulating
 *                 7. tokens/{mint}/holders_chart    only on the Analyst plan: are holders
 *                                                   joining or leaving (30 days, one point a day)
 *
 * Call 6 is made alongside 4 and 5 instead of waiting for `has_supply_breakdown`
 * from call 4, so a lookup stays two round trips (the voice path has a deadline).
 * Coins without a breakdown answer with an empty list.
 *
 * A failed optional call becomes a note in `dataGaps`; its values stay null.
 * Call 7 is the exception: the holder chart is an extra (and in beta), so if it
 * fails or is slow the check goes ahead without the trend and says nothing.
 */
const HOLDERS_CHART_BUDGET_MS = 3_000;

function withBudget<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export async function fetchTokenFacts(client: CoinGeckoClient, mint: string, now: () => Date = () => new Date()): Promise<TokenFacts> {
  const gaps: string[] = [];
  const [infoR, tokenR, poolsR] = await Promise.allSettled([
    client.getTokenInfo(mint),
    client.getToken(mint),
    client.getTokenPools(mint),
  ]);

  // If the two core calls both failed because of our key or rate limit, say that
  // instead of producing a report full of unknowns.
  if (infoR.status === "rejected" && tokenR.status === "rejected") {
    throw isAccessError(infoR.reason) ? infoR.reason : tokenR.reason;
  }

  const info = infoR.status === "fulfilled" ? infoR.value : null;
  const tokenRes = tokenR.status === "fulfilled" ? tokenR.value : null;
  const poolList = poolsR.status === "fulfilled" ? poolsR.value : null;

  if (infoR.status === "rejected") gaps.push("Safety details (holders, creator permissions) could not be loaded.");
  if (tokenR.status === "rejected") gaps.push("Price and liquidity could not be loaded.");
  if (poolsR.status === "rejected") gaps.push("The full list of trading pools could not be loaded, so the age may be understated.");

  const token = tokenRes?.data ?? null;
  if (!token && !info?.data) throw new TokenNotFoundError(mint);

  const coinId = token?.attributes.coingecko_coin_id ?? info?.data?.attributes.coingecko_coin_id ?? null;

  const [coinR, holdersR, supplyR, chartR] = await Promise.allSettled([
    coinId ? client.getCoin(coinId) : Promise.resolve<RawCoin | null>(null),
    client.supportsTopHolders ? client.getTopHolders(mint) : Promise.resolve<RawTopHoldersResponse | null>(null),
    coinId && client.supportsSupplyBreakdown
      ? client.getSupplyBreakdown(coinId)
      : Promise.resolve<RawSupplyBreakdown | null>(null),
    client.supportsAnalystData
      ? withBudget(client.getHoldersChart(mint, 30), HOLDERS_CHART_BUDGET_MS)
      : Promise.resolve<RawHoldersChartResponse | null>(null),
  ]);
  if (coinR.status === "rejected") gaps.push("Coingecko's listing details (notices, rank) could not be loaded.");
  if (holdersR.status === "rejected") gaps.push("The detailed top-holder list could not be loaded.");
  if (supplyR.status === "rejected") {
    gaps.push("Coingecko's list of team, treasury and locked wallets could not be loaded, so none were left out of the biggest-wallets count.");
  }

  return buildTokenFacts({
    mint,
    info,
    token,
    topPools: token ? topPoolsOf(token, tokenRes?.included) : [],
    poolList,
    coin: coinR.status === "fulfilled" ? coinR.value : null,
    topHolders: holdersR.status === "fulfilled" ? holdersR.value : null,
    supplyBreakdown: supplyR.status === "fulfilled" ? supplyR.value : null,
    holdersChart: chartR.status === "fulfilled" ? chartR.value : null,
    fetchedAt: now(),
    dataGaps: gaps,
  });
}
