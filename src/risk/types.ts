export type Verdict = "green" | "yellow" | "red";

/**
 * critical = on its own makes the verdict red
 * danger / caution = add risk points
 * unknown = the data was missing; we say so and never guess
 * info / good = context, no risk points
 */
export type ReasonLevel = "critical" | "danger" | "caution" | "unknown" | "info" | "good";

export type ReasonId =
  | "liquidity"
  | "pool_mismatch"
  | "holders"
  | "holder_trend"
  | "top10"
  | "non_circulating"
  | "mint_authority"
  | "freeze_authority"
  | "age"
  | "launchpad"
  | "activity"
  | "fake_volume"
  | "wash_trading"
  | "sell_pressure"
  | "price_move"
  | "listed"
  | "public_notice"
  | "additional_notice"
  | "dev_holding"
  | "small_cap"
  | "gt_score";

export interface RiskReason {
  id: ReasonId;
  level: ReasonLevel;
  /** Risk points this reason adds to the score (0 for good/info/unknown). */
  points: number;
  /** One plain-English sentence a beginner can read. */
  text: string;
  /** A few words for headlines, e.g. "almost no money to sell into". */
  short: string;
  /** The Coingecko API field(s) this came from. */
  field: string;
  /** The value that was read (null when unknown). */
  value: string | number | boolean | null;
}

export interface RiskReport {
  verdict: Verdict;
  /** 0-100, higher = riskier. Sum of reason points, capped. */
  score: number;
  /** One-line summary. */
  headline: string;
  /** Sorted most serious first. */
  reasons: RiskReason[];
  /** How many checks had no data. */
  unknownCount: number;
  /** The rating is ours. Coingecko supplies data, not this verdict. */
  ratedBy: "Gecko Guard";
  disclaimer: string;
}
