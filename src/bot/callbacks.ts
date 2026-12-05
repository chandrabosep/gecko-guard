/**
 * Callback data for inline buttons. Telegram allows 1-64 BYTES, so every
 * builder returns null when the payload would not fit and the caller simply
 * leaves that button out. A Solana address is at most 44 bytes, so the
 * address-based ones always fit.
 */
export const CALLBACK_DATA_MAX_BYTES = 64;

export const CB = {
  check: "chk",
  more: "more",
  buy: "buy",
  alternatives: "alt",
  query: "q",
  /** "Buy $5" under the amount question: payload is "<dollars>:<mint>". */
  buyAmount: "ba",
  /** A trade card's own buttons: payload is "<action>:<trade id>". */
  trade: "tr",
  /** Wallet buttons: payload is the action. */
  wallet: "w",
} as const;

export const TRADE_ACTION = { acknowledgeRisk: "ack", cancel: "x" } as const;
export const WALLET_ACTION = { connect: "connect", disconnect: "disconnect", portfolio: "portfolio" } as const;

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function build(prefix: string, payload: string): string | null {
  const data = `${prefix}:${payload}`;
  return payload.length > 0 && byteLength(data) <= CALLBACK_DATA_MAX_BYTES ? data : null;
}

export const callbackData = {
  /** Run a full check on a mint address. */
  check: (mint: string) => build(CB.check, mint),
  /** "Explain more" for a mint address. */
  more: (mint: string) => build(CB.more, mint),
  /** "Buy" under a verdict card: asks how much. */
  buy: (mint: string) => build(CB.buy, mint),
  /** A fixed dollar amount of a mint. */
  buyAmount: (usd: number, mint: string) => build(CB.buyAmount, `${usd}:${mint}`),
  /** "I understand the risk" on a red-token trade card. */
  tradeAcknowledge: (tradeId: string) => build(CB.trade, `${TRADE_ACTION.acknowledgeRisk}:${tradeId}`),
  tradeCancel: (tradeId: string) => build(CB.trade, `${TRADE_ACTION.cancel}:${tradeId}`),
  wallet: (action: (typeof WALLET_ACTION)[keyof typeof WALLET_ACTION]) => build(CB.wallet, action),
  /** "Show other tokens with this name" for a normalized query. */
  alternatives: (query: string) => build(CB.alternatives, query),
  /** Check a name or ticker. */
  query: (query: string) => build(CB.query, query),
};

/** Splits "prefix:payload"; payload may itself contain colons. */
export function parseCallbackData(data: string): { prefix: string; payload: string } | null {
  const i = data.indexOf(":");
  if (i <= 0 || i === data.length - 1) return null;
  return { prefix: data.slice(0, i), payload: data.slice(i + 1) };
}
