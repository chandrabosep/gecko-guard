import { formatUsd } from "../format.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import { SOL_DECIMALS } from "../solana/constants.js";
import { formatAmountNumber, formatBps, formatPct, formatTokenAmount } from "./amounts.js";
import type { OrderFailure, Refusal, SubmitFailure } from "./service.js";
import { FIAT, isFiat, type FiatCode, type QuoteView, type TradeLimits, type TradePlan, type TradeResult } from "./types.js";

/**
 * A trade in plain words. The Telegram card and the sign page are both built
 * from these rows, so the two can never say different things. Plain text only:
 * each front-end does its own escaping.
 */

export interface SummaryRow {
  label: string;
  value: string;
  note?: string;
}

/** ₹500, $10, €5.50, ₹5,190.04. Whole amounts without decimals, others with two (up to four under one unit). */
export function formatMoney(amount: number, fiat: FiatCode): string {
  const options = Number.isInteger(amount) ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(amount) < 1 ? 4 : 2 };
  return `${FIAT[fiat].symbol}${amount.toLocaleString("en-US", options)}`;
}

function shortWallet(address: string): string {
  return address.length <= 12 ? address : `${address.slice(0, 4)}…${address.slice(-4)}`;
}

export function tradeTitle(plan: Pick<TradePlan, "side" | "target">): string {
  return `${plan.side === "buy" ? "Buy" : "Sell"} ${plan.target.symbol}`;
}

/** How the stated amount became the amount that leaves the wallet, with the CoinGecko rate that was used. */
export function conversionNote(plan: Pick<TradePlan, "conversion" | "target">): string | null {
  const c = plan.conversion;
  switch (c.kind) {
    case "direct":
      return null;
    case "fiat_to_asset":
      return `${formatMoney(c.amount, c.fiat)} at 1 ${c.asset} = ${formatMoney(c.assetPriceInFiat, c.fiat)} (CoinGecko rate)`;
    case "tokens_to_asset":
      return (
        `${formatAmountNumber(c.tokens)} ${c.tokenSymbol} at ${formatUsd(c.tokenPriceUsd)} each, with 1 ${c.asset} = ${formatUsd(c.assetPriceUsd)} (CoinGecko rates). ` +
        "A swap fixes what you pay, so the amount you receive is an estimate."
      );
    case "value_to_tokens": {
      const stated = isFiat(c.unit) ? formatMoney(c.amount, c.unit) : `${formatAmountNumber(c.amount)} ${c.unit}`;
      const inUsd = c.unit === "USD" ? "" : ` (about ${formatUsd(c.usdValue)})`;
      return `${stated}${inUsd} of ${c.tokenSymbol} at ${formatUsd(c.tokenPriceUsd)} each (CoinGecko rate)`;
    }
    case "portion": {
      const share = c.percent >= 100 ? "all" : c.percent === 50 ? "half" : `${formatAmountNumber(c.percent)}%`;
      return `${share} of the ${formatTokenAmount(c.balanceRaw, plan.target.decimals)} ${plan.target.symbol} in your wallet`;
    }
  }
}

function lamportsText(lamports: number): string {
  return `${formatTokenAmount(BigInt(Math.max(0, Math.round(lamports))), SOL_DECIMALS)} SOL`;
}

/** The rows of a trade, for a given quote (the card's, or the fresh one at approval time). */
export function tradeRows(plan: TradePlan, quote: QuoteView = plan.quote): SummaryRow[] {
  const rows: SummaryRow[] = [];
  const note = conversionNote(plan);
  rows.push({ label: "You pay", value: `${formatTokenAmount(quote.inAmountRaw, plan.input.decimals)} ${plan.input.symbol}`, ...(note ? { note } : {}) });
  rows.push({ label: "You receive (estimate)", value: `${formatTokenAmount(quote.outAmountRaw, plan.output.decimals)} ${plan.output.symbol}` });
  if (quote.minOutRaw !== null && quote.slippageBps !== null) {
    rows.push({
      label: "At the very least",
      value: `${formatTokenAmount(quote.minOutRaw, plan.output.decimals)} ${plan.output.symbol}`,
      note: `If the price slips more than ${formatBps(quote.slippageBps)} the swap cancels itself`,
    });
  }
  const value = quote.inUsdValue ?? plan.estimateUsd;
  if (value !== null) rows.push({ label: "Value", value: `about ${formatUsd(value)}`, note: quote.inUsdValue !== null ? "Jupiter's valuation" : "at CoinGecko's price" });
  rows.push({ label: "Price impact", value: formatPct(quote.priceImpactPct), note: "How much this trade itself moves the price against you" });
  if (quote.feeBps !== null) rows.push({ label: "Jupiter fee", value: formatBps(quote.feeBps), note: "Already included in the amounts above" });
  if (quote.gasless) rows.push({ label: "Network fee", value: "paid by Jupiter for this swap" });
  else if (quote.networkFeeLamports !== null) {
    const rent = quote.rentLamports !== null && quote.rentLamports > 0 ? `Plus a one-off ${lamportsText(quote.rentLamports)} deposit, because your wallet has not held this token before` : null;
    rows.push({ label: "Network fee", value: `about ${lamportsText(quote.networkFeeLamports)}`, ...(rent ? { note: rent } : {}) });
  }
  return rows;
}

export function riskSummary(plan: Pick<TradePlan, "risk">): { emoji: string; label: string; headline: string; concerns: string[] } | null {
  if (!plan.risk) return null;
  const display = VERDICT_DISPLAY[plan.risk.verdict];
  return { emoji: display.emoji, label: display.label, headline: plan.risk.headline, concerns: plan.risk.concerns };
}

export function walletText(plan: Pick<TradePlan, "wallet">): string {
  return shortWallet(plan.wallet);
}

/** "12:01:05 UTC" */
export function quoteTimeText(at: number): string {
  return `${new Date(at).toISOString().slice(11, 19)} UTC`;
}

export function minutesLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 60_000));
}

// ---------------------------------------------------------------- refusals

/** Why a trade was not prepared, in words for the person who asked. Never suggests anything was bought or sold. */
export function refusalText(refusal: Refusal, side: "buy" | "sell", limits: TradeLimits): string {
  const verb = side === "buy" ? "buy" : "sell";
  switch (refusal.code) {
    case "no_token":
      return `Which token do you want to ${verb}? For example: ${side === "buy" ? "buy $5 of BONK" : "sell half my BONK"}.`;
    case "no_amount":
      return side === "buy"
        ? "How much do you want to buy? Give an amount, for example: buy $5 of BONK, or buy 500 rupees of BONK."
        : "How much do you want to sell? For example: sell half my BONK, sell all my BONK, or sell $5 of BONK.";
    case "token_not_found":
      return `I couldn't find a Solana token called "${refusal.query}". Check the spelling, or use the token's contract address.`;
    case "lookup_failed":
      return `I couldn't check that token just now, so I haven't prepared anything. A ${verb} is only prepared after the token has been checked. Please try again in a moment.`;
    case "balance_unavailable":
      return "I couldn't read your wallet's balance just now, so I can't work out how much to sell. Nothing was prepared. Please try again in a moment.";
    case "same_asset":
      return "That would swap a token for itself. Nothing was prepared.";
    case "token_details":
      return "I couldn't read that token's details, so I can't prepare a trade for it.";
    case "no_price":
      return `CoinGecko has no price for ${refusal.symbol} right now, so I can't convert that amount. ${
        side === "buy" ? "Try an amount in SOL instead, for example: buy 0.05 SOL of the token." : "Try a share instead, for example: sell half."
      }`;
    case "no_value":
      return `I couldn't work out what this trade is worth in dollars, so I can't check it against the ${formatUsd(limits.maxTradeUsd)} limit. Nothing was prepared.`;
    case "no_balance":
      return `Your connected wallet doesn't hold any ${refusal.symbol}, so there is nothing to sell.`;
    case "insufficient_balance":
      return `Your wallet holds ${refusal.have} ${refusal.symbol}, which is less than the ${refusal.want} ${refusal.symbol} that order needs. Try a smaller amount, or: sell all my ${refusal.symbol}.`;
    case "amount_too_small":
      return "That amount is too small to trade.";
    case "over_cap":
      return `That trade is worth about ${formatUsd(refusal.valueUsd)}, which is above this bot's limit of ${formatUsd(refusal.capUsd)} per trade. Nothing was prepared. Try a smaller amount.`;
    case "price_impact":
      return refusal.pct === null
        ? "Jupiter did not say how much this trade would move the price, so I won't prepare it."
        : `This trade would move the price ${formatPct(refusal.pct)} against you, which is above the ${formatPct(refusal.maxPct)} limit. ` +
            "That usually means there is too little money in the pool for a trade this size. Nothing was prepared. Try a smaller amount.";
    case "slippage":
      return `The swap would need a slippage allowance of ${formatBps(refusal.bps)}, above the ${formatBps(refusal.maxBps)} limit. Nothing was prepared.`;
    case "insufficient_funds":
      return `Your wallet doesn't have enough ${refusal.symbol} for this trade. Nothing was prepared.`;
    case "insufficient_sol":
      return "Your wallet doesn't have enough SOL to pay the network fee. Keep about 0.01 SOL in it for fees. Nothing was prepared.";
    case "no_route":
      return `Jupiter couldn't find a way to make that swap${refusal.reason ? ` (${refusal.reason.replace(/\.$/, "")})` : ""}. Nothing was prepared.`;
    case "quote_unavailable":
      return "I couldn't get a live quote just now, so nothing was prepared. Please try again in a moment.";
  }
}

/** Why the sign page was not given a transaction. */
export function orderFailureText(code: OrderFailure, plan: TradePlan | null, refusal: Refusal | undefined, limits: TradeLimits): string {
  switch (code) {
    case "unknown_link":
      return "This approval link has expired or was already used. Ask Gecko Guard for the trade again in Telegram.";
    case "already_used":
      return "This trade has already been sent. Each approval link works once.";
    case "cancelled":
      return "This trade was cancelled. Ask Gecko Guard again in Telegram if you still want it.";
    case "wrong_wallet":
      return `This trade was prepared for wallet ${plan ? shortWallet(plan.wallet) : "you connected"}. Switch to that wallet in your wallet app, or connect this one with /wallet in Telegram and ask again.`;
    case "risk_not_acknowledged":
      return "This token is rated high risk. Go back to Telegram and tap “I understand the risk” on the trade card first.";
    case "too_many_quotes":
      return "Too many quotes were requested for this link. Ask Gecko Guard for the trade again in Telegram.";
    case "busy":
      return "A quote is already being fetched. Give it a moment.";
    case "refused":
      return refusal ? refusalText(refusal, plan?.side ?? "buy", limits).replace(/Nothing was prepared\./g, "Nothing was sent.") : "I couldn't get a live quote just now. Please try again.";
  }
}

export function submitFailureText(code: SubmitFailure, plan: TradePlan | null): string {
  switch (code) {
    case "unknown_link":
      return "This approval link has expired or was already used. Ask Gecko Guard for the trade again in Telegram.";
    case "already_used":
      return "This trade has already been sent. Each approval link works once.";
    case "cancelled":
      return "This trade was cancelled.";
    case "no_order":
      return "There is no quote waiting for a signature. Get a fresh quote first.";
    case "bad_transaction":
      return "What came back from the wallet was not a signed transaction. Nothing was sent.";
    case "wrong_signer":
      return `That was not signed by wallet ${plan ? shortWallet(plan.wallet) : "this trade belongs to"}. Nothing was sent.`;
    case "expired":
      return "The quote ran out before it was approved (a quote only lasts about a minute). Nothing was sent. Get a fresh quote and approve it straight away.";
  }
}

// ------------------------------------------------------------------ results

export interface ResultText {
  headline: string;
  lines: string[];
}

/** What happened to a signed trade. Amounts are only stated when Jupiter reported them. */
export function resultText(plan: TradePlan, result: TradeResult): ResultText {
  const lines: string[] = [];
  if (result.status === "success") {
    if (result.inputRaw !== null && result.outputRaw !== null) {
      lines.push(
        `You paid ${formatTokenAmount(result.inputRaw, plan.input.decimals)} ${plan.input.symbol} and received ${formatTokenAmount(result.outputRaw, plan.output.decimals)} ${plan.output.symbol}.`,
      );
    } else {
      lines.push(`The swap of ${formatTokenAmount(plan.amountRaw, plan.input.decimals)} ${plan.input.symbol} for ${plan.output.symbol} is confirmed. The exact amount received is on the explorer page.`);
    }
    if (result.via === "rpc") lines.push("It was sent through the Solana network directly, because Jupiter's own sender did not take it.");
    return { headline: `${tradeTitle(plan)}: done`, lines };
  }
  if (result.status === "failed") {
    lines.push(result.reason ?? "The swap did not go through. Nothing was swapped.");
    if (result.signature) lines.push("The network keeps its small fee for a transaction that reached it.");
    lines.push("To try again, send the request once more.");
    return { headline: `${tradeTitle(plan)}: not completed`, lines };
  }
  lines.push(result.reason ?? "The swap was sent, but it had not confirmed when I stopped waiting.");
  lines.push("It may still go through. Check the explorer link or your wallet before trying again, so you don't trade twice.");
  return { headline: `${tradeTitle(plan)}: sent, not confirmed yet`, lines };
}
