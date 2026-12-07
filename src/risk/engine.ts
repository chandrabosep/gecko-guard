import { formatAge, formatChangePct, formatCount, formatSharePct, formatUsd } from "../format.js";
import type { TokenFacts, TriState } from "../types.js";
import { RISK_DISCLAIMER, THRESHOLDS as T } from "./thresholds.js";
import type { ReasonId, ReasonLevel, RiskReason, RiskReport, Verdict } from "./types.js";

/**
 * Deterministic risk engine: TokenFacts in, RiskReport out. No I/O, no
 * randomness, no clock (age is measured against `facts.fetchedAt`), so the
 * same facts always give the same verdict.
 *
 * The verdict is Gecko Guard's own reading of Coingecko API data. Coingecko
 * does not publish a red/yellow/green rating.
 *
 * Missing data is reported as an "unknown" reason. It never earns a good
 * mark, and enough of it stops a token from being rated green.
 */

const DAY_MS = 86_400_000;

/** Checks where a missing value on its own blocks a green verdict. */
const MUST_KNOW: ReadonlySet<ReasonId> = new Set(["liquidity", "mint_authority", "freeze_authority"]);
/** Checks where two or more missing values block a green verdict. */
const SHOULD_KNOW: ReadonlySet<ReasonId> = new Set(["holders", "top10", "age", "activity", "listed"]);

const LEVEL_ORDER: Record<ReasonLevel, number> = { critical: 0, danger: 1, caution: 2, unknown: 3, info: 4, good: 5 };

type ReasonInput = Omit<RiskReason, "points"> & { points?: number };

function reason(input: ReasonInput): RiskReason {
  return { ...input, points: input.points ?? 0 };
}

function liquidity(f: TokenFacts): RiskReason[] {
  const field = "onchain token: total_reserve_in_usd";
  const v = f.liquidityUsd;
  if (v === null) {
    return [reason({ id: "liquidity", level: "unknown", field, value: null, short: "liquidity unknown",
      text: "Unknown: we couldn't find out how much money is available for trading this token." })];
  }
  const usd = formatUsd(v);
  const out: RiskReason[] = [];
  if (v < T.liquidityUsd.nearZero) {
    out.push(reason({ id: "liquidity", level: "critical", points: T.verdict.red, field, value: v,
      short: "almost no money to sell into",
      text: `Only about ${usd} is available to buy this token back from you. You would very likely be unable to sell.` }));
  } else if (v < T.liquidityUsd.critical) {
    out.push(reason({ id: "liquidity", level: "critical", points: T.verdict.red, field, value: v,
      short: "very little money to sell into",
      text: `Only about ${usd} is available for trading. Selling even a small amount could be hard.` }));
  } else if (v < T.liquidityUsd.thin) {
    out.push(reason({ id: "liquidity", level: "caution", points: T.liquidityUsd.points.thin, field, value: v,
      short: "thin trading money",
      text: `About ${usd} is available for trading. That's thin, so the price can jump around and larger sales are hard.` }));
  } else if (v < T.liquidityUsd.modest) {
    out.push(reason({ id: "liquidity", level: "caution", points: T.liquidityUsd.points.modest, field, value: v,
      short: "modest trading money",
      text: `About ${usd} is available for trading. That's fine for small amounts but tight for bigger ones.` }));
  } else {
    out.push(reason({ id: "liquidity", level: "good", field, value: v, short: "healthy trading money",
      text: `About ${usd} is available for trading, so buying and selling small amounts should be easy.` }));
  }

  // Trap seen in live data: a pool shows millions while the token's own side is a few dollars.
  const biggestPool = f.pools.reduce<number | null>(
    (max, p) => (p.reserveUsd !== null && (max === null || p.reserveUsd > max) ? p.reserveUsd : max),
    null,
  );
  if (
    biggestPool !== null &&
    biggestPool >= T.poolMismatch.minPoolReserveUsd &&
    v < biggestPool * T.poolMismatch.maxTokenSideRatio
  ) {
    out.push(reason({ id: "pool_mismatch", level: "danger", points: T.poolMismatch.points,
      field: "pool: reserve_in_usd vs token: total_reserve_in_usd", value: biggestPool,
      short: "trading pool looks bigger than it is",
      text: `A trading pool for this token shows ${formatUsd(biggestPool)}, but only ${usd} of it is on this token's side. That gap is a common way to look bigger than it really is.` }));
  }
  return out;
}

function holders(f: TokenFacts): RiskReason[] {
  const field = "token info: holders.count";
  const v = f.holderCount;
  if (v === null) {
    return [reason({ id: "holders", level: "unknown", field, value: null, short: "holder count unknown",
      text: "Unknown: we couldn't get the number of wallets holding this token." })];
  }
  const n = formatCount(v);
  if (v < T.holders.tiny) {
    return [reason({ id: "holders", level: "danger", points: T.holders.points.tiny, field, value: v,
      short: "almost nobody holds it",
      text: `Only ${n} wallets hold this token. That's a tiny group, not a real community.` })];
  }
  if (v < T.holders.small) {
    return [reason({ id: "holders", level: "caution", points: T.holders.points.small, field, value: v,
      short: "few holders",
      text: `Only ${n} wallets hold this token, which is a small community.` })];
  }
  if (v < T.holders.modest) {
    return [reason({ id: "holders", level: "info", points: T.holders.points.modest, field, value: v,
      short: "modest number of holders",
      text: `${n} wallets hold this token.` })];
  }
  return [reason({ id: "holders", level: "good", field, value: v, short: "many holders",
    text: `${n} wallets hold this token.` })];
}

/** Holders leaving is a warning; holders joining is only worth a mention. Says nothing without the chart. */
function holderTrend(f: TokenFacts): RiskReason[] {
  const trend = f.holderTrend ?? null;
  if (trend === null || trend.latestCount < T.holderTrend.minHolders) return [];
  const field = "holders_chart: token_holders_list";
  /** "12.3%": the size of a change, for a sentence that already says fell or grew. */
  const size = (pct: number) => formatChangePct(Math.abs(pct)).replace("+", "");
  const d7 = trend.change7dPct;
  const d30 = trend.change30dPct;
  if (d7 !== null && d7 <= T.holderTrend.danger7d) {
    return [reason({ id: "holder_trend", level: "danger", points: T.holderTrend.points.danger, field, value: d7,
      short: "holders are leaving fast",
      text: `The number of wallets holding it fell ${size(d7)} in the last week. People are leaving quickly.` })];
  }
  if (d7 !== null && d7 <= T.holderTrend.caution7d) {
    return [reason({ id: "holder_trend", level: "caution", points: T.holderTrend.points.caution, field, value: d7,
      short: "holders are leaving",
      text: `The number of wallets holding it fell ${size(d7)} in the last week.` })];
  }
  if (d30 !== null && d30 <= T.holderTrend.caution30d) {
    return [reason({ id: "holder_trend", level: "caution", points: T.holderTrend.points.caution, field, value: d30,
      short: "holders have been leaving",
      text: `The number of wallets holding it fell ${size(d30)} over the last 30 days.` })];
  }
  if (d7 !== null && d7 >= T.holderTrend.growing7d) {
    return [reason({ id: "holder_trend", level: "info", field, value: d7, short: "more holders this week",
      text: `The number of wallets holding it grew ${size(d7)} in the last week. New holders can be real people or bots.` })];
  }
  return [];
}

/**
 * A big, long-running, widely held token, judged only from API data (see
 * `THRESHOLDS.established`). Any missing input means "not established".
 */
function isEstablished(f: TokenFacts, now: Date): boolean {
  if (f.coingeckoListed !== true) return false;
  if (f.marketCapRank === null || f.marketCapRank > T.established.maxRank) return false;
  if (f.oldestPoolCreatedAt === null) return false;
  const days = (now.getTime() - Date.parse(f.oldestPoolCreatedAt)) / DAY_MS;
  if (!(days >= T.established.minAgeDays)) return false;
  if (f.liquidityUsd === null || f.liquidityUsd < T.liquidityUsd.modest) return false;
  if (f.holderCount === null || f.holderCount < T.holders.modest) return false;
  return true;
}

/** Share of supply Coingecko does not count as circulating, or null when it can't be read cleanly. */
function notCirculatingPct(f: TokenFacts): number | null {
  const { circulatingSupply: circulating, totalSupply: total } = f;
  if (circulating === null || total === null || total <= 0 || circulating < 0 || circulating > total) return null;
  return (1 - circulating / total) * 100;
}

function top10(f: TokenFacts, now: Date): RiskReason[] {
  const exLp = f.top10Source === "top_holders_ex_lp";
  const held = exLp ? f.nonCirculatingHolders : null;
  const field = !exLp
    ? "token info: holders.distribution_percentage.top_10"
    : held
      ? "top_holders: percentage (LP accounts and supply_breakdown non-circulating wallets removed)"
      : "top_holders: percentage (LP accounts removed)";
  const v = f.top10HolderPct;
  if (v === null) {
    return [reason({ id: "top10", level: "unknown", field, value: null, short: "biggest holders unknown",
      text: "Unknown: we couldn't see how much the biggest wallets hold." })];
  }
  const pct = formatSharePct(v);
  const scope = !exLp
    ? "this count includes exchange and trading-pool wallets"
    : held
      ? `trading-pool wallets and ${held.count === 1 ? "one wallet" : `${formatCount(held.count)} wallets`} Coingecko lists as not in circulation are not counted`
      : "trading-pool wallets are not counted";
  const limits = exLp ? T.top10Pct.exLp : T.top10Pct.inclusive;
  if (v >= T.top10Pct.critical) {
    return [reason({ id: "top10", level: "critical", points: T.verdict.red, field, value: v,
      short: "10 wallets hold almost everything",
      text: `The 10 biggest wallets hold ${pct} of all tokens. A handful of holders control nearly everything and could crash the price by selling.` })];
  }
  if (v > limits.caution && isEstablished(f, now)) {
    // The API does not say whose these wallets are, so we say exactly that. See THRESHOLDS.established.
    const idle = held ? null : notCirculatingPct(f);
    const supply = idle !== null && idle >= 1 ? ` Coingecko counts ${formatSharePct(idle)} of all tokens as not in circulation.` : "";
    return [reason({ id: "top10", level: "caution", points: T.top10Pct.points.established, field, value: v,
      short: "big wallets hold a large share",
      text: `The 10 biggest wallets hold ${pct} of all tokens (${scope}). On big, long-running projects these are often team, treasury or exchange wallets, but the data doesn't tell us whose they are.${supply} If large holders sell, the price can still fall.` })];
  }
  if (v > limits.danger) {
    return [reason({ id: "top10", level: "danger", points: T.top10Pct.points.danger, field, value: v,
      short: "a few wallets hold most of it",
      text: `The 10 biggest wallets hold ${pct} of all tokens (${scope}). If they sell, the price can fall hard.` })];
  }
  if (v > limits.caution) {
    return [reason({ id: "top10", level: "caution", points: T.top10Pct.points.caution, field, value: v,
      short: "ownership is concentrated",
      text: `The 10 biggest wallets hold ${pct} of all tokens (${scope}). That's a lot in few hands.` })];
  }
  return [reason({ id: "top10", level: "good", field, value: v, short: "ownership is spread out",
    text: `The 10 biggest wallets hold ${pct} of all tokens (${scope}).` })];
}

/** `"Team"`, `"Team" and "Vesting Vault"`, `"A", "B", "C" and others`. Labels are Coingecko's own words. */
function quotedList(labels: string[]): string {
  const shown = labels.slice(0, 3).map((label) => `"${label.length > 40 ? `${label.slice(0, 39)}…` : label}"`);
  if (labels.length > 3) return `${shown.join(", ")} and others`;
  if (shown.length <= 1) return shown.join("");
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/** Big wallets that were left out of the top-10 count because Coingecko names them as non-circulating. */
function nonCirculating(f: TokenFacts): RiskReason[] {
  const held = f.top10Source === "top_holders_ex_lp" ? f.nonCirculatingHolders : null;
  if (!held || held.count === 0) return [];
  const field = "coins/{id}/supply_breakdown: non_circulating_wallets, matched by address to top_holders";
  const pct = formatSharePct(held.pct);
  const labelled = held.labels.length > 0 ? `, labelled ${quotedList(held.labels)}` : "";
  const who =
    held.count === 1
      ? `Coingecko lists one of the biggest wallets, holding ${pct} of all tokens, as not in circulation${labelled}. We left it out of the biggest-wallets count.`
      : `Coingecko lists ${formatCount(held.count)} of the biggest wallets, holding ${pct} of all tokens between them, as not in circulation${labelled}. We left them out of the biggest-wallets count.`;
  if (held.pct > T.nonCirculating.largePct) {
    return [reason({ id: "non_circulating", level: "caution", points: T.nonCirculating.points, field, value: held.pct,
      short: "a large share is not in circulation yet",
      text: `${who} That is a large part of all tokens, and if they are released later they could be sold.` })];
  }
  return [reason({ id: "non_circulating", level: "info", field, value: held.pct,
    short: "some big wallets are not in circulation",
    text: `${who} If those tokens are released later, they could be sold.` })];
}

function authority(f: TokenFacts, kind: "mint" | "freeze"): RiskReason[] {
  const id: ReasonId = kind === "mint" ? "mint_authority" : "freeze_authority";
  const field = `token info: ${kind}_authority`;
  const state: TriState = kind === "mint" ? f.mintAuthority : f.freezeAuthority;
  if (state === "unknown") {
    return [reason({ id, level: "unknown", field, value: null,
      short: kind === "mint" ? "can't tell if supply is locked" : "can't tell if tokens can be frozen",
      text: kind === "mint"
        ? "Unknown: we couldn't check whether new tokens can still be created."
        : "Unknown: we couldn't check whether your tokens could be frozen." })];
  }
  if (state === "no") {
    return [reason({ id, level: "good", field, value: "no",
      short: kind === "mint" ? "supply is locked" : "tokens can't be frozen",
      text: kind === "mint"
        ? "No one can create new tokens, so the supply can't be inflated."
        : "No one can freeze the tokens in your wallet." })];
  }
  const established =
    f.coingeckoListed === true && f.marketCapRank !== null && f.marketCapRank <= T.authority.establishedRank;
  if (established) {
    return [reason({ id, level: "caution", points: T.authority.points.established, field, value: "yes",
      short: kind === "mint" ? "issuer can create more tokens" : "issuer can freeze tokens",
      text: kind === "mint"
        ? "The issuer can still create new tokens. That's normal for company-run tokens such as stablecoins, but it means you are trusting the issuer."
        : "The issuer can freeze tokens in a wallet. That's normal for company-run tokens such as stablecoins, but it means you are trusting the issuer." })];
  }
  if (f.coingeckoListed === true) {
    return [reason({ id, level: "danger", points: T.authority.points.listed, field, value: "yes",
      short: kind === "mint" ? "creator can create more tokens" : "creator can freeze tokens",
      text: kind === "mint"
        ? "The creator can still create new tokens at any time, which would make existing ones worth less."
        : "The creator can freeze the tokens in your wallet, which would stop you from selling." })];
  }
  return [reason({ id, level: "critical", points: T.verdict.red, field, value: "yes",
    short: kind === "mint" ? "creator can create unlimited tokens" : "creator can freeze your tokens",
    text: kind === "mint"
      ? "The creator can still create unlimited new tokens, and the token isn't listed on Coingecko. New tokens could make yours worthless."
      : "The creator can freeze the tokens in your wallet, and the token isn't listed on Coingecko. You could be blocked from selling." })];
}

function age(f: TokenFacts, now: Date): RiskReason[] {
  const out: RiskReason[] = [];
  const fromPool = f.oldestPoolCreatedAt;
  const since = fromPool ?? f.launchpad?.completedAt ?? null;
  const field = fromPool ? "pools: oldest pool_created_at" : "launchpad_details.completed_at";
  if (since === null) {
    out.push(reason({ id: "age", level: "unknown", field: "pools: oldest pool_created_at", value: null,
      short: "age unknown", text: "Unknown: we couldn't tell how long this token has been trading." }));
  } else {
    const days = Math.max(0, now.getTime() - Date.parse(since)) / DAY_MS;
    const span = formatAge(since, now);
    if (days < T.ageDays.brandNew) {
      out.push(reason({ id: "age", level: "danger", points: T.ageDays.points.brandNew, field, value: since,
        short: "brand new",
        text: `It started trading ${span} ago, as far as we can see. Brand-new tokens are where most scams happen.` }));
    } else if (days < T.ageDays.veryNew) {
      out.push(reason({ id: "age", level: "caution", points: T.ageDays.points.veryNew, field, value: since,
        short: "only days old",
        text: `It has only been trading for about ${span}, as far as we can see. Very new tokens are risky.` }));
    } else if (days < T.ageDays.new) {
      out.push(reason({ id: "age", level: "caution", points: T.ageDays.points.new, field, value: since,
        short: "less than a month old",
        text: `It has been trading for about ${span}, as far as we can see. That's still new.` }));
    } else if (days < T.ageDays.young) {
      out.push(reason({ id: "age", level: "info", points: T.ageDays.points.young, field, value: since,
        short: "a few months old",
        text: `It has been trading for at least ${span}.` }));
    } else {
      out.push(reason({ id: "age", level: "good", field, value: since, short: "has been around a while",
        text: `It has been trading for at least ${span}.` }));
    }
  }

  if (f.launchpad?.completed === false) {
    const pct = f.launchpad.graduationPct;
    out.push(reason({ id: "launchpad", level: "caution", points: T.launchpad.points,
      field: "launchpad_details.completed", value: false, short: "still in its launch phase",
      text: pct === null
        ? "It is still in its launch phase and hasn't moved to a regular trading pool yet."
        : `It is still in its launch phase (${formatSharePct(pct)} of the way) and hasn't moved to a regular trading pool yet.` }));
  }
  return out;
}

function activity(f: TokenFacts): RiskReason[] {
  const field = "pools: transactions.h24";
  const t = f.trades24h;
  if (t === null) {
    return [reason({ id: "activity", level: "unknown", field, value: null, short: "trading activity unknown",
      text: "Unknown: we couldn't see recent trading activity." })];
  }
  const out: RiskReason[] = [];
  const trades = t.buys24h + t.sells24h;
  const n = formatCount(trades);
  const where = t.poolsCounted === 1 ? "in its main trading pool" : `across ${t.poolsCounted} trading pools`;
  if (trades < T.activity.deadTrades) {
    out.push(reason({ id: "activity", level: "danger", points: T.activity.points.dead, field, value: trades,
      short: "almost nobody is trading it",
      text: `Only ${n} trades happened in the last 24 hours ${where}. Almost nobody is actually trading it.` }));
  } else if (trades < T.activity.quietTrades) {
    out.push(reason({ id: "activity", level: "caution", points: T.activity.points.quiet, field, value: trades,
      short: "little trading",
      text: `Only ${n} trades happened in the last 24 hours ${where}. Trading is quiet.` }));
  } else {
    out.push(reason({ id: "activity", level: "good", field, value: trades, short: "actively traded",
      text: `${n} trades happened in the last 24 hours ${where}.` }));
  }

  // Staged volume: a lot of money moved by a handful of trades, or by a handful of wallets.
  const volume = f.volume24hUsd;
  const fewTrades = volume !== null && volume >= T.fakeVolume.minVolumeUsd && trades < T.fakeVolume.maxTrades;
  // Wallets and volume are both sums over the same pools, so they describe the same trading.
  const wallets = t.uniqueTraders24h;
  const poolVolume = t.volume24hUsd;
  const fewWallets =
    wallets !== null &&
    poolVolume !== null &&
    wallets > 0 &&
    wallets <= T.fakeVolume.maxWallets &&
    poolVolume >= T.fakeVolume.minVolumeUsd &&
    poolVolume / wallets >= T.fakeVolume.minVolumePerWalletUsd;
  if (fewWallets && wallets !== null && poolVolume !== null) {
    const who = wallets === 1 ? "a single wallet" : `only ${formatCount(wallets)} wallets`;
    out.push(reason({ id: "fake_volume", level: "danger", points: T.fakeVolume.points,
      field: "pools: volume_usd.h24 vs transactions.h24.unique_traders", value: poolVolume,
      short: "trading volume looks staged",
      text: `It shows ${formatUsd(poolVolume)} of trading in 24 hours, but ${who} did all of it (${n} trades). A few wallets trading back and forth is a common way to fake activity.` }));
  } else if (fewTrades) {
    out.push(reason({ id: "fake_volume", level: "danger", points: T.fakeVolume.points,
      field: "token: volume_usd.h24 vs pools: transactions.h24", value: volume,
      short: "trading volume looks staged",
      text: `It shows ${formatUsd(volume)} of trading in 24 hours from only ${n} trades. Large volume from a handful of trades often means the activity is staged.` }));
  }

  if (trades >= T.sellPressure.minTrades && t.sells24h / trades > T.sellPressure.sellShare) {
    out.push(reason({ id: "sell_pressure", level: "caution", points: T.sellPressure.points,
      field: "pools: transactions.h24.sells vs buys", value: t.sells24h,
      short: "more selling than buying",
      text: `Far more people are selling than buying right now (${formatCount(t.sells24h)} sells against ${formatCount(t.buys24h)} buys in 24 hours).` }));
  }
  return out;
}

/**
 * 24h volume against token-side liquidity. Very high turnover is what volume
 * bots produce; thresholds and their sources are in THRESHOLDS.washTrading.
 */
function washTrading(f: TokenFacts): RiskReason[] {
  const field = "token: volume_usd.h24 vs total_reserve_in_usd";
  const volume = f.volume24hUsd;
  const money = f.liquidityUsd;
  if (volume === null || money === null) {
    return [reason({ id: "wash_trading", level: "unknown", field, value: null,
      short: "can't compare trading with pool money",
      text: "Unknown: we couldn't compare how much is traded with how much money is in its trading pools." })];
  }
  if (volume < T.washTrading.minVolumeUsd) return [];
  if (money <= 0) {
    return [reason({ id: "wash_trading", level: "danger", points: T.washTrading.points.danger, field, value: volume,
      short: "trading looks unnaturally busy",
      text: `Trading looks unnaturally busy: ${formatUsd(volume)} traded in 24 hours with no money available in its trading pools. This can be faked to make a token look popular.` })];
  }
  const ratio = volume / money;
  if (ratio <= T.washTrading.cautionRatio) return [];
  const value = Math.round(ratio * 100) / 100;
  const times = formatCount(ratio);
  if (ratio > T.washTrading.dangerRatio) {
    return [reason({ id: "wash_trading", level: "danger", points: T.washTrading.points.danger, field, value,
      short: "trading looks unnaturally busy",
      text: `Trading looks unnaturally busy for how little money is in its pools: ${formatUsd(volume)} traded in 24 hours against about ${formatUsd(money)} available, roughly ${times} times over. This can be faked to make a token look popular.` })];
  }
  return [reason({ id: "wash_trading", level: "caution", points: T.washTrading.points.caution, field, value,
    short: "unusually busy trading for its size",
    text: `${formatUsd(volume)} of it changed hands in the last 24 hours, roughly ${times} times the ${formatUsd(money)} available in its trading pools. Trading that busy for so little money is unusual, and it can be faked to make a token look popular.` })];
}

function priceMove(f: TokenFacts): RiskReason[] {
  const v = f.priceChange24hPct;
  if (v === null) return [];
  const field =
    f.priceChangeSource === "coingecko_market_data"
      ? "coins/{id}: market_data.price_change_percentage_24h"
      : "top pool: price_change_percentage.h24";
  const pct = formatChangePct(v);
  if (v <= T.priceMove.crashPct) {
    return [reason({ id: "price_move", level: "danger", points: T.priceMove.points.crash, field, value: v,
      short: "price is collapsing",
      text: `The price moved ${pct} in the last 24 hours. That's a collapse.` })];
  }
  if (v <= T.priceMove.dropPct) {
    return [reason({ id: "price_move", level: "caution", points: T.priceMove.points.drop, field, value: v,
      short: "price is falling fast",
      text: `The price moved ${pct} in the last 24 hours.` })];
  }
  if (v >= T.priceMove.spikePct) {
    return [reason({ id: "price_move", level: "caution", points: T.priceMove.points.spike, field, value: v,
      short: "price spiked very fast",
      text: `The price moved ${pct} in the last 24 hours. Spikes like that often reverse just as fast.` })];
  }
  return [];
}

function listing(f: TokenFacts): RiskReason[] {
  const field = "onchain token: coingecko_coin_id";
  if (f.coingeckoListed === null) {
    return [reason({ id: "listed", level: "unknown", field, value: null, short: "listing status unknown",
      text: "Unknown: we couldn't check whether this token is listed on Coingecko." })];
  }
  if (!f.coingeckoListed) {
    return [reason({ id: "listed", level: "caution", points: T.listing.notListedPoints, field, value: null,
      short: "not listed on Coingecko",
      text: "It isn't listed on Coingecko, so no independent team has reviewed it. Many copycat tokens are unlisted." })];
  }
  const rank = f.marketCapRank === null ? "" : ` (ranked #${formatCount(f.marketCapRank)} by market value)`;
  return [reason({ id: "listed", level: "good", field, value: f.coingeckoCoinId, short: "listed on Coingecko",
    text: `It is listed on Coingecko${rank}.` })];
}

function notices(f: TokenFacts): RiskReason[] {
  const out: RiskReason[] = [];
  if (f.publicNotice) {
    out.push(reason({ id: "public_notice", level: "caution", points: T.notices.publicNoticePoints,
      field: "coins/{id}: public_notice", value: f.publicNotice, short: "Coingecko has posted a warning notice",
      text: `Coingecko has posted a notice about this token: "${f.publicNotice}"` }));
  }
  for (const notice of f.additionalNotices) {
    out.push(reason({ id: "additional_notice", level: "info", points: T.notices.additionalNoticePoints,
      field: "coins/{id}: additional_notices", value: notice, short: "Coingecko added a note",
      text: `Coingecko adds this note: "${notice}"` }));
  }
  return out;
}

function devHolding(f: TokenFacts): RiskReason[] {
  const field = "token info: developer_holding_percentage";
  const v = f.devHoldingPct;
  if (v === null) {
    return [reason({ id: "dev_holding", level: "unknown", field, value: null, short: "creator's share unknown",
      text: "Unknown: we couldn't see how much the creator's wallet holds." })];
  }
  const pct = formatSharePct(v);
  if (v > T.devHoldingPct.danger) {
    return [reason({ id: "dev_holding", level: "danger", points: T.devHoldingPct.points.danger, field, value: v,
      short: "creator holds a big share",
      text: `The creator's wallet still holds ${pct} of all tokens and could sell them at any time.` })];
  }
  if (v > T.devHoldingPct.caution) {
    return [reason({ id: "dev_holding", level: "caution", points: T.devHoldingPct.points.caution, field, value: v,
      short: "creator still holds some",
      text: `The creator's wallet still holds ${pct} of all tokens.` })];
  }
  return [reason({ id: "dev_holding", level: "good", field, value: v, short: "creator holds little",
    text: `The creator's wallet holds ${pct} of all tokens.` })];
}

function smallCap(f: TokenFacts): RiskReason[] {
  const useMarketCap = f.marketCapUsd !== null;
  const v = f.marketCapUsd ?? f.fdvUsd;
  if (v === null || v >= T.smallCapUsd.limit) return [];
  return [reason({ id: "small_cap", level: "caution", points: T.smallCapUsd.points,
    field: useMarketCap ? "onchain token: market_cap_usd" : "onchain token: fdv_usd", value: v,
    short: "very small token",
    text: `It's a very small token: all of it together is valued at about ${formatUsd(v)}. Small tokens can swing wildly in price.` })];
}

function gtScore(f: TokenFacts): RiskReason[] {
  const field = "token info: gt_score";
  const v = f.gtScore;
  if (v === null) return [];
  const score = Math.round(v);
  if (v < T.gtScore.low) {
    return [reason({ id: "gt_score", level: "info", points: T.gtScore.lowPoints, field, value: v,
      short: "low automated health score",
      text: `GeckoTerminal's automated health score is low (${score} out of 100). We treat it as a minor signal.` })];
  }
  return [reason({ id: "gt_score", level: v >= T.gtScore.high ? "good" : "info", field, value: v,
    short: "automated health score",
    text: `GeckoTerminal's automated health score is ${score} out of 100. We treat it as a minor signal.` })];
}

function headline(verdict: Verdict, reasons: RiskReason[], blockedByUnknowns: boolean): string {
  const serious = reasons.filter((r) => r.level === "critical" || r.level === "danger");
  const cautions = reasons.filter((r) => r.level === "caution");
  const list = (items: RiskReason[]) => items.slice(0, 2).map((r) => r.short).join(", and ");
  if (verdict === "red") {
    return serious.length > 0
      ? `Serious warning signs: ${list(serious)}.`
      : `Several warning signs add up: ${list(cautions)}.`;
  }
  if (verdict === "yellow") {
    const flagged = [...serious, ...cautions];
    if (flagged.length > 0) return `Be careful: ${list(flagged)}.`;
    if (blockedByUnknowns) return "We couldn't check enough to call this one, so treat it with care.";
    return "A few small things to keep in mind.";
  }
  return "No major warning signs in the data we checked. It can still lose value.";
}

export interface AssessOptions {
  /** Defaults to `facts.fetchedAt`, which keeps the result reproducible. */
  now?: Date;
}

export function assessRisk(facts: TokenFacts, options: AssessOptions = {}): RiskReport {
  const now = options.now ?? new Date(facts.fetchedAt);

  const reasons: RiskReason[] = [
    ...liquidity(facts),
    ...holders(facts),
    ...holderTrend(facts),
    ...top10(facts, now),
    ...nonCirculating(facts),
    ...authority(facts, "mint"),
    ...authority(facts, "freeze"),
    ...age(facts, now),
    ...activity(facts),
    ...washTrading(facts),
    ...priceMove(facts),
    ...listing(facts),
    ...notices(facts),
    ...devHolding(facts),
    ...smallCap(facts),
    ...gtScore(facts),
  ];

  const score = Math.min(100, reasons.reduce((sum, r) => sum + r.points, 0));
  const hasCritical = reasons.some((r) => r.level === "critical");

  const unknown = reasons.filter((r) => r.level === "unknown");
  const blockedByUnknowns =
    unknown.some((r) => MUST_KNOW.has(r.id)) || unknown.filter((r) => SHOULD_KNOW.has(r.id)).length >= 2;
  const hasPublicNotice = reasons.some((r) => r.id === "public_notice");

  let verdict: Verdict;
  if (hasCritical || score >= T.verdict.red) verdict = "red";
  else if (score >= T.verdict.yellow || blockedByUnknowns || hasPublicNotice) verdict = "yellow";
  else verdict = "green";

  reasons.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || b.points - a.points);

  return {
    verdict,
    score,
    headline: headline(verdict, reasons, blockedByUnknowns),
    reasons,
    unknownCount: unknown.length,
    ratedBy: "Gecko Guard",
    disclaimer: RISK_DISCLAIMER,
  };
}
