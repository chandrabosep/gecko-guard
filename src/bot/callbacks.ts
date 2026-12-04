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
} as const;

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
  /** "Buy" (coming soon) for a mint address. */
  buy: (mint: string) => build(CB.buy, mint),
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
