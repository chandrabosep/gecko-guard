export const INTENT_TYPES = ["explain", "compare", "question", "buy", "sell", "portfolio", "help", "unknown"] as const;
export type IntentType = (typeof INTENT_TYPES)[number];

export const CURRENCIES = ["SOL", "USDC", "USD", "INR", "EUR", "GBP", "PERCENT", "TOKEN"] as const;
/**
 * Unit of `amount`. USD, INR, EUR and GBP are ordinary money (dollars, rupees,
 * euros, pounds); PERCENT = share of a holding ("sell half"); TOKEN = units of
 * the token itself.
 */
export type Currency = (typeof CURRENCIES)[number];

export interface Intent {
  type: IntentType;
  /** Ticker, name or mint address as the user wrote it. */
  token?: string;
  /** Second token, for "compare A and B". */
  otherToken?: string;
  amount?: number;
  currency?: Currency;
  /** Which parser produced this. */
  source: "regex" | "llm";
}
