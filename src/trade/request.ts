import type { Intent } from "../llm/types.js";
import type { BaseAsset } from "../solana/constants.js";
import type { TradeRequest } from "./types.js";

/**
 * A parsed buy or sell message as a trade request. Only what the message says
 * goes in: a missing amount stays missing, and the trade flow asks for it.
 */

const PAY_WITH = /\b(?:with|using|from|paying(?: with| in)?|in)\s+(?:my\s+)?(usdc|sol|solana)\b/i;
const PAY_OUT = /\b(?:for|to|into)\s+(usdc|sol|solana)\b/i;

function assetOf(word: string | undefined): BaseAsset | undefined {
  if (!word) return undefined;
  return word.toLowerCase() === "usdc" ? "USDC" : "SOL";
}

/** "buy $10 of WIF with USDC" pays with USDC; "sell half my WIF for USDC" pays out USDC. Default is SOL. */
export function counterAssetIn(text: string, side: "buy" | "sell"): BaseAsset | undefined {
  return assetOf((side === "buy" ? PAY_WITH : PAY_OUT).exec(text)?.[1]);
}

export function tradeRequestFromIntent(intent: Pick<Intent, "type" | "token" | "amount" | "currency">, text: string): TradeRequest | null {
  if (intent.type !== "buy" && intent.type !== "sell") return null;
  const amount = typeof intent.amount === "number" && Number.isFinite(intent.amount) && intent.amount > 0 ? intent.amount : null;
  return {
    side: intent.type,
    token: (intent.token ?? "").trim(),
    amount,
    // A bare number counts units of the token itself.
    unit: amount === null ? null : (intent.currency ?? "TOKEN"),
    counter: counterAssetIn(text, intent.type),
  };
}

/** Words that point back at the conversation instead of naming a token. */
export function isPronounToken(token: string | undefined): boolean {
  return token === undefined || /^(it|that|this|them|those|these|the same|same|one|some|more)?$/i.test(token.trim());
}
