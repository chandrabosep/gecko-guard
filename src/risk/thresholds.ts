/**
 * Every threshold and point value used by the risk engine, in one place.
 *
 * These are Gecko Guard's own choices, not Coingecko's. Starting points were
 * the thresholds in Coingecko's Long Tail Builder Kit recipes (liquidity
 * under $10K "can't really be sold", top-10 over 50% flagged, active mint or
 * freeze authority as a hard gate, developer holding over 20%), tightened
 * for people who are new to crypto. Each block added later says whether its
 * numbers come from the kit or are ours, and what live data they were
 * checked against.
 *
 * Kit source: https://github.com/cg-growth/content/tree/main/hackathon-kits/long-tail-builder-kit
 * (site/recipes/trading-screener/score.js and config.json, read on 4 Dec 2026).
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
  /**
   * Holders joining or leaving, from the daily holder chart (Analyst plan).
   * Our own numbers. Checked on 7 Dec 2026 against the 30-day charts of the
   * six tokens in test/fixtures/http-pro: JUP and TRUMP moved under 1% in a
   * month, and ORCA's only move was a one-day recount in the data, which
   * `holderTrendOf` throws away. So a 10% fall spread over a week is unusual
   * for a token people keep, and a 25% fall means a quarter of the holders left.
   */
  holderTrend: {
    /** Below this many holders a handful of wallets moves the percentage, and the holder-count rule already warns. */
    minHolders: 200,
    /** 7-day change, percent. */
    caution7d: -10,
    danger7d: -25,
    /** 30-day change, percent. */
    caution30d: -25,
    /** 7-day growth worth a mention. Information only: new holders can be bots. */
    growing7d: 10,
    points: { caution: 6, danger: 12 },
  },
  top10Pct: {
    critical: 90,
    /** Number from token info, which includes exchange and pool wallets. */
    inclusive: { danger: 70, caution: 50 },
    /** Number from top_holders with LP accounts removed (Analyst plan). */
    exLp: { danger: 60, caution: 40 },
    /**
     * `established` is what an established token (see `established` below)
     * gets for any share over a limit and under `critical`: the caution
     * points, never the danger ones. See the note on `established`.
     */
    points: { danger: 30, caution: 15, established: 15 },
  },
  /**
   * "Established" token: every condition must hold, all from API data.
   *   - listed on Coingecko and ranked in its top 500 by market cap
   *   - at least a year since its oldest visible pool was created
   *   - token-side liquidity and holder count both at the level the checks
   *     above already call good (`liquidityUsd.modest`, `holders.modest`)
   * Our own choice. The kit has no such notion; it only separates tokenized
   * stocks from other tokens.
   *
   * What it changes, and only for the top-10 concentration check:
   *
   * Live calls on 4 Dec 2026 (JUP, BONK, WIF, PYTH, JTO, RAY) showed that the
   * API does not say who the big wallets of these tokens are. In 1,553
   * top_holders rows across 46 tokens the labels were null (94%), "LP",
   * "Pool Authority", and bare fragments such as "Wallet 3", "1" and "2";
   * none says team, treasury, locked or exchange.
   * /coins/{id}/supply_breakdown does name such wallets for some coins (PUMP,
   * TRUMP, ORCA, DRIFT, ME, TNSR), and those are left out of the count by
   * the normalizer, but it is empty for the six above. So for JUP (top 10
   * hold 64.7%) we cannot confirm the usual explanation, and the engine does
   * not pretend to. Details: docs/research/coingecko.md, section 7.1.
   *
   * Decision: on an established token an unexplained share over the limit
   * stays a visible caution with honest wording ("the data doesn't tell us
   * whose they are"), and still adds points, but only the caution amount
   * (15). That is under the yellow line (20) on purpose: the scenario this
   * check exists for, a few insiders dumping a token nobody else holds, is
   * far less likely for a top-500 token with at least a year of trading,
   * healthy liquidity and thousands of holders, and large holders selling
   * there is ordinary market risk. Together with any other 5 points it
   * still turns yellow, and 90% or more is still red for everyone.
   */
  established: {
    maxRank: 500,
    minAgeDays: 365,
  },
  /**
   * Wallets left out of the top-10 count because Coingecko's supply breakdown
   * lists them as non-circulating. They are always shown. Above `largePct`
   * of all tokens it becomes a caution, because that much supply may still
   * come to market. The limit is the one at which unidentified wallets
   * become a caution (`top10Pct.exLp.caution`); the points are lower than
   * for those (10, which cannot turn a token yellow by itself) because
   * Coingecko has identified these wallets. Our own choice.
   */
  nonCirculating: { largePct: 40, points: 10 },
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
  /**
   * Volume that a handful of trades or a handful of wallets produced.
   * Our own choice; the kit has no equivalent (its megafilter screen only
   * asks for 500+ transactions).
   *
   * The wallet rule was calibrated on 387 Solana pools from live pool
   * searches on 4 Dec 2026 (180 of them with $10K+ of 24h volume). All 127
   * pools with more than 30 wallets stayed under $22.1K of volume per wallet
   * (the highest was cbBTC/USDC, with 1,501 wallets). 50 look-alike pools
   * ("PEPE / USDC", "DOGE / USDC", "SOL-USDT / USDC") showed $155K to $673K
   * of volume from 2 to 10 wallets, which is $42K to $164K per wallet, and
   * one more pool had 8 wallets making 800 trades for $43K ($5.4K each).
   * Both conditions are needed: few wallets alone is normal for a quiet
   * token. Details: docs/research/coingecko.md, section 7.2.
   *
   * Trades per wallet was measured too and is NOT used: it is highest on
   * legitimate majors (RAY 16, PYTH 14, JitoSOL 14) because of arbitrage bots.
   */
  fakeVolume: {
    minVolumeUsd: 10_000,
    maxTrades: 50,
    /** At most this many distinct wallets ... */
    maxWallets: 10,
    /** ... each accounting for at least this much volume on average. */
    minVolumePerWalletUsd: 5_000,
    points: 20,
  },
  /**
   * 24h volume compared with the money in the token's pools ("turnover").
   *
   * Where it comes from: the kit's trading recipe (score.js, liquidityScore)
   * divides a pool's 24h volume by its reserve, gives full marks from 0.2x to
   * 5x, labels anything over 5x "high, may include wash trading" and stops
   * marking down at 20x.
   *
   * What we changed and why:
   *  - Our denominator is token-side liquidity (`total_reserve_in_usd`), the
   *    same number the liquidity check uses, not a pool's two-sided reserve.
   *    It is about half as big for a balanced pool, so the same trading gives
   *    a ratio about twice the kit's.
   *  - 5x would flag legitimate tokens. Live on 4 Dec 2026: BONK 0.5x,
   *    WIF 0.2x, JUP 2.2x, PYTH 0.8x, JTO 0.5x, wrapped SOL 0.2x, USDC 3.1x,
   *    TSLAx 3.4x, and bridged majors traded through concentrated pools at
   *    cbBTC 14.3x, WETH 12.3x, WBTC 10.9x, ZEC 10.4x. Day-old trending
   *    tokens sat at 80x to 410x, and the look-alike tokens described under
   *    `fakeVolume` at 1,850x and up.
   *  - So caution starts at 20x, the ratio at which the kit stops marking
   *    down, and danger at 50x: our own choice, above every legitimate token
   *    measured and below the day-old trending ones. Two older trending
   *    tokens (39x each) fall in the caution band.
   *
   * Points are capped by design: this check and `fakeVolume` together add at
   * most 40, under the red line (50), so busy trading alone can make a token
   * yellow but never red.
   */
  washTrading: {
    /** Below this much volume the ratio means little. Same floor as `fakeVolume`. */
    minVolumeUsd: 10_000,
    cautionRatio: 20,
    dangerRatio: 50,
    points: { caution: 10, danger: 20 },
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
  "Risk rating is Gecko Guard's own analysis of Coingecko API data, not a Coingecko rating and not financial advice.";
