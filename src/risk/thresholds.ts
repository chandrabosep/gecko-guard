/**
 * Every threshold and point value used by the risk engine, in one place.
 *
 * These are Gecko Guard's own choices, not CoinGecko's. Starting points were
 * the thresholds in CoinGecko's Long Tail Builder Kit recipes (liquidity
 * under $10K "can't really be sold", top-10 over 50% flagged, active mint or
 * freeze authority as a hard gate, developer holding over 20%), tightened
 * for people who are new to crypto.
 */
export const THRESHOLDS = {
  verdict: {
    /** Score at or above this is RED (a critical reason is RED regardless). */
    red: 50,
    /** Score at or above this is YELLOW. */
    yellow: 20,
  },
  liquidityUsd: {
    critical: 10_000,
    nearZero: 1_000,
    thin: 50_000,
    modest: 250_000,
    /** Thin liquidity alone is enough for yellow. */
    points: { thin: 20, modest: 10 },
  },
  poolMismatch: {
    /** A pool this big ... */
    minPoolReserveUsd: 100_000,
    /** ... while the token side is under this fraction of it. */
    maxTokenSideRatio: 0.01,
    points: 15,
  },
  holders: {
    tiny: 100,
    small: 1_000,
    modest: 5_000,
    points: { tiny: 35, small: 12, modest: 4 },
  },
  top10Pct: {
    critical: 90,
    /** Number from token info, which includes exchange and pool wallets. */
    inclusive: { danger: 70, caution: 50 },
    /** Number from top_holders with LP accounts removed (Analyst plan). */
    exLp: { danger: 60, caution: 40 },
    points: { danger: 30, caution: 15 },
  },
  authority: {
    /** Listed coins ranked this high are treated as issuer-run (stablecoin-like). */
    establishedRank: 300,
    points: { listed: 25, established: 8 },
  },
  ageDays: {
    brandNew: 1,
    veryNew: 7,
    new: 30,
    young: 90,
    points: { brandNew: 30, veryNew: 20, new: 10, young: 4 },
  },
  launchpad: { points: 20 },
  activity: {
    deadTrades: 50,
    quietTrades: 200,
    points: { dead: 20, quiet: 8 },
  },
  fakeVolume: {
    minVolumeUsd: 10_000,
    maxTrades: 50,
    points: 20,
  },
  sellPressure: {
    minTrades: 100,
    sellShare: 0.65,
    points: 10,
  },
  priceMove: {
    crashPct: -50,
    dropPct: -25,
    spikePct: 200,
    points: { crash: 20, drop: 10, spike: 8 },
  },
  listing: { notListedPoints: 10 },
  notices: { publicNoticePoints: 15, additionalNoticePoints: 5 },
  devHoldingPct: { danger: 20, caution: 5, points: { danger: 25, caution: 8 } },
  smallCapUsd: { limit: 1_000_000, points: 10 },
  /** GT Score is supporting evidence only (BONK scores under 60). */
  gtScore: { low: 30, high: 70, lowPoints: 5 },
} as const;

export const RISK_DISCLAIMER =
  "Risk rating is Gecko Guard's own analysis of CoinGecko API data, not a CoinGecko rating and not financial advice.";
