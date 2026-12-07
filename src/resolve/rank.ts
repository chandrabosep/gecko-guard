import type { RiskReport } from "../risk/types.js";
import type { TokenFacts } from "../types.js";

/**
 * Ranking for "which token did the user most likely mean?".
 *
 * Inputs follow the disambiguation recipe in docs/research/coingecko.md 3(b):
 * Coingecko-listed first, then token-side liquidity, holders, 24h volume and
 * trade counts on a log scale, with demotions for the patterns copycat
 * tokens show. The weights are Gecko Guard's own.
 *
 * Deliberately NOT used: a pool's `reserve_in_usd`. Live data has fake "PEPE"
 * tokens whose pool shows $3.9M while the token's own side is $84.
 */

export interface Candidate {
  facts: TokenFacts;
  /** How the name matched the query. */
  match: "symbol" | "name";
  /** True once token info (holders, authorities) was loaded for this candidate. */
  enriched: boolean;
  rankScore: number;
  /** Risk read on the facts we have for this candidate (partial until checked in full). */
  risk: RiskReport;
}

export const RANK_WEIGHTS = {
  listed: 25,
  symbolMatch: 10,
  liquidityPerDecade: 6, // from $100, max 5 decades ($10M+)
  volumePerDecade: 2, // from $100, max 5 decades
  holdersPerDecade: 3, // from 10 holders, max 5 decades
  tradesPerDecade: 2.5, // from 1 trade, max 4 decades
  ageMax: 5, // reached at one year
  demote: {
    authority: 15,
    top10Extreme: 20,
    top10High: 10,
    tinyHolders: 15,
    nearZeroLiquidity: 30,
    lowLiquidity: 15,
    stagedVolume: 10,
  },
} as const;

const DAY_MS = 86_400_000;

function decades(value: number | null, floorExp: number, maxDecades: number): number {
  if (value === null || value <= 0) return 0;
  return Math.min(maxDecades, Math.max(0, Math.log10(value) - floorExp));
}

export function rankScore(facts: TokenFacts, match: "symbol" | "name" = "symbol"): number {
  const W = RANK_WEIGHTS;
  let score = 0;

  if (facts.coingeckoListed === true) score += W.listed;
  if (match === "symbol") score += W.symbolMatch;

  score += decades(facts.liquidityUsd, 2, 5) * W.liquidityPerDecade;
  score += decades(facts.volume24hUsd, 2, 5) * W.volumePerDecade;
  score += decades(facts.holderCount, 1, 5) * W.holdersPerDecade;

  const trades = facts.trades24h ? facts.trades24h.buys24h + facts.trades24h.sells24h : null;
  score += decades(trades, 0, 4) * W.tradesPerDecade;

  if (facts.oldestPoolCreatedAt) {
    const days = (Date.parse(facts.fetchedAt) - Date.parse(facts.oldestPoolCreatedAt)) / DAY_MS;
    score += Math.min(1, Math.max(0, days / 365)) * W.ageMax;
  }

  // Demotions: patterns of copycat or unsellable tokens.
  if (facts.mintAuthority === "yes") score -= W.demote.authority;
  if (facts.freezeAuthority === "yes") score -= W.demote.authority;
  if (facts.top10HolderPct !== null) {
    if (facts.top10HolderPct >= 90) score -= W.demote.top10Extreme;
    else if (facts.top10HolderPct > 60) score -= W.demote.top10High;
  }
  if (facts.holderCount !== null && facts.holderCount < 100) score -= W.demote.tinyHolders;
  if (facts.liquidityUsd !== null) {
    if (facts.liquidityUsd < 1_000) score -= W.demote.nearZeroLiquidity;
    else if (facts.liquidityUsd < 10_000) score -= W.demote.lowLiquidity;
  }
  if (facts.volume24hUsd !== null && facts.volume24hUsd >= 10_000 && trades !== null && trades < 50) {
    score -= W.demote.stagedVolume;
  }

  return Math.round(score * 100) / 100;
}

/** Highest score first; ties broken by liquidity, then by mint for a stable order. */
export function sortCandidates<T extends { rankScore: number; facts: TokenFacts }>(candidates: T[]): T[] {
  return [...candidates].sort(
    (a, b) =>
      b.rankScore - a.rankScore ||
      (b.facts.liquidityUsd ?? -1) - (a.facts.liquidityUsd ?? -1) ||
      a.facts.mint.localeCompare(b.facts.mint),
  );
}
