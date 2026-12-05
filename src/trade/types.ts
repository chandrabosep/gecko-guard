import type { Verdict } from "../risk/types.js";
import type { BaseAsset } from "../solana/constants.js";

/** Ordinary currencies an amount can be stated in. Converted with CoinGecko's simple price. */
export const FIAT = {
  USD: { symbol: "$", vs: "usd", name: "US dollars" },
  INR: { symbol: "₹", vs: "inr", name: "Indian rupees" },
  EUR: { symbol: "€", vs: "eur", name: "euros" },
  GBP: { symbol: "£", vs: "gbp", name: "British pounds" },
} as const;

export type FiatCode = keyof typeof FIAT;

export function isFiat(unit: string | null | undefined): unit is FiatCode {
  return typeof unit === "string" && Object.hasOwn(FIAT, unit);
}

/** PERCENT = share of a holding ("sell half"); TOKEN = units of the token itself. */
export type TradeUnit = FiatCode | BaseAsset | "TOKEN" | "PERCENT";

/** What the user asked for, before anything is looked up. */
export interface TradeRequest {
  side: "buy" | "sell";
  /** Name, ticker or contract address, as given. */
  token: string;
  amount: number | null;
  unit: TradeUnit | null;
  /** What a buy is paid with, or what a sale pays out. SOL unless the user said USDC. */
  counter?: BaseAsset | undefined;
}

export type TradeOrigin = "telegram" | "alexa" | "agent";

export interface TradeLimits {
  /** Largest trade, in US dollars. */
  maxTradeUsd: number;
  /** Largest slippage a swap may be built with, in basis points. */
  maxSlippageBps: number;
  /** A quote that moves the price more than this many percent is refused. */
  maxPriceImpactPct: number;
}

export const DEFAULT_LIMITS: TradeLimits = { maxTradeUsd: 50, maxSlippageBps: 300, maxPriceImpactPct: 3 };

export interface TradeAsset {
  mint: string;
  symbol: string;
  name: string | null;
  decimals: number;
}

/** How a stated amount became the amount that is swapped. Every rate is CoinGecko's. */
export type Conversion =
  /** The amount was given in the asset that is paid or sold: nothing to convert. */
  | { kind: "direct" }
  /** "500 rupees of BONK": money turned into the asset that pays. */
  | { kind: "fiat_to_asset"; fiat: FiatCode; amount: number; asset: string; assetPriceInFiat: number }
  /** "buy 1000 BONK": a number of tokens priced in dollars, then turned into the asset that pays. */
  | { kind: "tokens_to_asset"; tokens: number; tokenSymbol: string; tokenPriceUsd: number; asset: string; assetPriceUsd: number }
  /** "sell $5 of BONK": money turned into a number of tokens. */
  | { kind: "value_to_tokens"; unit: FiatCode | BaseAsset; amount: number; usdValue: number; tokenSymbol: string; tokenPriceUsd: number }
  /** "sell half my BONK". */
  | { kind: "portion"; percent: number; balanceRaw: bigint };

/** The numbers of one Jupiter quote. All of them are Jupiter's. */
export interface QuoteView {
  inAmountRaw: bigint;
  outAmountRaw: bigint;
  /** Least the swap may pay out before it cancels itself. */
  minOutRaw: bigint | null;
  slippageBps: number | null;
  /** Percent, as a loss. */
  priceImpactPct: number;
  feeBps: number | null;
  inUsdValue: number | null;
  outUsdValue: number | null;
  /** Signature + priority fee the wallet pays, in lamports. Null when Jupiter did not say. */
  networkFeeLamports: number | null;
  /** One-off deposit for a new token account, in lamports (returned if the account is closed). */
  rentLamports: number | null;
  gasless: boolean;
  /** Epoch milliseconds the quote was taken. */
  at: number;
}

export interface TradeRisk {
  verdict: Verdict;
  headline: string;
  /** The engine's own short phrases for the worst findings. */
  concerns: string[];
}

export type TradeStatus =
  | "pending"
  /** A signed transaction was accepted for sending. From here the link is used up. */
  | "submitted"
  | "done"
  | "failed"
  | "cancelled";

/** An order fetched for the wallet at tap time, kept so the signed transaction can be checked against it. */
export interface LiveOrder {
  requestId: string;
  /** Base64 unsigned transaction, exactly as Jupiter built it. */
  transaction: string;
  lastValidBlockHeight: number | null;
  quote: QuoteView;
}

export interface TradePlan {
  /** Short public id, used in Telegram button data. Useless without the chat it belongs to. */
  id: string;
  /** Secret one-time token in the approval link. */
  token: string;
  chatId: number;
  /** The wallet the trade was prepared for. Only this wallet can be given the transaction. */
  wallet: string;
  origin: TradeOrigin;
  side: "buy" | "sell";
  /** The token being bought or sold. */
  target: TradeAsset;
  /** What leaves the wallet. */
  input: TradeAsset;
  /** What arrives in the wallet. */
  output: TradeAsset;
  amountRaw: bigint;
  conversion: Conversion;
  /** Dollar value from CoinGecko prices. Null when CoinGecko has no price for the token. */
  estimateUsd: number | null;
  /** The quote shown on the card. */
  quote: QuoteView;
  /** Null only for trades of SOL itself, which the risk engine does not rate. */
  risk: TradeRisk | null;
  /** A buy of a red token: the approval link is withheld until the user says they understand. */
  riskAckRequired: boolean;
  riskAcked: boolean;
  status: TradeStatus;
  createdAt: number;
  expiresAt: number;
  /** How many times a transaction has been built for this plan. */
  ordersBuilt: number;
  liveOrder: LiveOrder | null;
  result: TradeResult | null;
  /** Telegram message id of the card, so it can be updated. */
  cardMessageId: number | null;
}

export interface TradeResult {
  status:
    | "success"
    /** It reached the chain and was rejected there, or could not be sent at all. Nothing was swapped. */
    | "failed"
    /** It was sent but we could not see it confirm. It may still go through. */
    | "unknown";
  signature: string | null;
  /** Who landed it: Jupiter's /execute, or our own RPC node as the fallback. */
  via: "jupiter" | "rpc";
  /** Amounts that actually moved, when Jupiter reported them. */
  inputRaw: bigint | null;
  outputRaw: bigint | null;
  /** Plain-English reason for a failure. */
  reason: string | null;
  /** Jupiter's result code, when there was one. */
  code: number | null;
  /** The wallet changed the transaction before signing (Phantom may add its Lighthouse guard instructions). */
  walletModified: boolean;
}
