/**
 * Amount arithmetic for trades. Chain amounts are integers in a token's
 * smallest unit ("raw"), so they are kept as bigint from the balance read to
 * the Jupiter request. Floating point is only used where a price is involved,
 * and the result is rounded down to a whole raw unit, never up.
 */

/** 10^decimals as a bigint. */
function scale(decimals: number): bigint {
  return 10n ** BigInt(decimals);
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new RangeError(`unsupported token decimals: ${decimals}`);
}

/**
 * A decimal amount ("1.5", 0.0963) in raw units, rounded down. Returns null for
 * anything that is not a non-negative plain number.
 */
export function toRaw(amount: number | string, decimals: number): bigint | null {
  assertDecimals(decimals);
  let text: string;
  if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount < 0) return null;
    if (amount >= 1e21) return null;
    // The shortest decimal that reads back as this number (0.3 stays "0.3"), never in exponent notation.
    text = amount.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
  } else {
    text = amount.trim();
  }
  const match = /^(\d+)(?:\.(\d*))?$/.exec(text);
  if (!match) return null;
  const whole = match[1] ?? "0";
  const fraction = (match[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(whole) * scale(decimals) + BigInt(fraction === "" ? "0" : fraction);
}

/** Raw units as an exact decimal string: (1500000n, 6) -> "1.5". */
export function fromRaw(raw: bigint, decimals: number): string {
  assertDecimals(decimals);
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const whole = abs / scale(decimals);
  const fraction = (abs % scale(decimals)).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/** Raw units as a number, for multiplying by a price. Loses precision past 15 digits, which only affects display and estimates. */
export function rawToNumber(raw: bigint, decimals: number): number {
  return Number(fromRaw(raw, decimals));
}

/**
 * A share of a balance in raw units, rounded down: half of 5 is 2. 100 percent
 * is the whole balance, exactly. Percentages are honoured to two decimal places.
 */
export function portionOf(balanceRaw: bigint, percent: number): bigint {
  if (!Number.isFinite(percent) || percent <= 0) return 0n;
  if (percent >= 100) return balanceRaw;
  return (balanceRaw * BigInt(Math.round(percent * 100))) / 10_000n;
}

/**
 * How much of an asset a sum of money buys, in raw units, rounded down.
 * `money` and `pricePerUnit` must be in the same currency.
 */
export function moneyToRaw(money: number, pricePerUnit: number, decimals: number): bigint | null {
  if (!Number.isFinite(money) || !Number.isFinite(pricePerUnit) || money <= 0 || pricePerUnit <= 0) return null;
  return toRaw(money / pricePerUnit, decimals);
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * A token amount for people: grouped, with as many decimals as the size calls
 * for (none above a thousand, up to four significant ones for small amounts).
 * It is cut, not rounded up, so it never shows more than the exact amount.
 */
export function formatTokenAmount(raw: bigint, decimals: number): string {
  const exact = fromRaw(raw, decimals);
  const [whole = "0", fraction = ""] = exact.split(".");
  if (whole.length >= 4 || fraction === "") return group(whole);
  let keep: number;
  if (whole !== "0") keep = whole.length >= 2 ? 2 : 4;
  else {
    const leadingZeros = /^0*/.exec(fraction)?.[0].length ?? 0;
    keep = Math.min(decimals, leadingZeros + 4);
  }
  const cut = fraction.slice(0, keep).replace(/0+$/, "");
  return cut === "" ? group(whole) : `${group(whole)}.${cut}`;
}

/** The same, from a plain number (portfolio rows, where the API gives a decimal balance). */
export function formatAmountNumber(value: number): string {
  if (!Number.isFinite(value)) return "unknown";
  const abs = Math.abs(value);
  if (abs >= 1e12) return `${trim((value / 1e12).toFixed(2))}T`;
  if (abs >= 1e9) return `${trim((value / 1e9).toFixed(2))}B`;
  if (abs >= 1e6) return `${trim((value / 1e6).toFixed(2))}M`;
  if (abs >= 1000) return group(Math.round(value).toString());
  if (abs >= 1) return trim(value.toFixed(abs >= 10 ? 2 : 4));
  if (abs === 0) return "0";
  const places = Math.min(12, Math.max(4, 3 - Math.floor(Math.log10(abs))));
  return trim(value.toFixed(places));
}

function trim(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** Basis points as a percentage: 50 -> "0.5%", 300 -> "3%". */
export function formatBps(bps: number): string {
  return `${trim((bps / 100).toFixed(2))}%`;
}

/** A percentage with two significant decimals at most: 0.5931 -> "0.59%", 0.004 -> "less than 0.01%". */
export function formatPct(pct: number): string {
  if (pct > 0 && pct < 0.01) return "less than 0.01%";
  return `${trim(pct.toFixed(2))}%`;
}
