/** Number/time formatting shared by the risk engine's sentences and the bot's cards. */

function trimZeros(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** $1.31M, $130.3K, $84, $0.00000198. Never uses exponent notation. */
export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unknown";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs >= 1e12) return `${sign}$${trimZeros((abs / 1e12).toFixed(2))}T`;
  if (abs >= 1e9) return `${sign}$${trimZeros((abs / 1e9).toFixed(2))}B`;
  if (abs >= 1e6) return `${sign}$${trimZeros((abs / 1e6).toFixed(2))}M`;
  if (abs >= 1e3) return `${sign}$${trimZeros((abs / 1e3).toFixed(1))}K`;
  if (abs >= 100) return `${sign}$${abs.toFixed(0)}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs === 0) return "$0";
  // Small prices: keep 3 significant digits, e.g. 0.00000198.
  const decimals = Math.min(18, Math.max(2, 2 - Math.floor(Math.log10(abs))));
  return `${sign}$${trimZeros(abs.toFixed(decimals))}`;
}

/** A gain or a loss in dollars: +$12.40, -$3.10. */
export function formatSignedUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unknown";
  const text = formatUsd(Math.abs(value));
  return value < 0 ? `-${text}` : `+${text}`;
}

/** Signed change: +12.3%, -5.4%, 0%. */
export function formatChangePct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unknown";
  const rounded = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  if (rounded === 0) return "0%";
  return `${rounded > 0 ? "+" : "-"}${trimZeros(Math.abs(rounded).toFixed(1))}%`;
}

/**
 * Share of supply: 40.7%, 99.99%. Truncates instead of rounding near 100 so
 * 99.9997 never shows as a misleading "100%".
 */
export function formatSharePct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unknown";
  if (value > 99.9 && value < 100) return `${trimZeros((Math.floor(value * 100) / 100).toFixed(2))}%`;
  return `${trimZeros((Math.round(value * 10) / 10).toFixed(1))}%`;
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unknown";
  return Math.round(value).toLocaleString("en-US");
}

/** Age between two instants in plain words: "3 hours", "5 days", "7 months", "3 years". */
export function formatAge(fromIso: string, to: Date): string {
  const ms = Math.max(0, to.getTime() - Date.parse(fromIso));
  const hours = ms / 3_600_000;
  if (hours < 1) return "less than an hour";
  if (hours < 48) return plural(Math.floor(hours), "hour");
  const days = hours / 24;
  if (days < 60) return plural(Math.floor(days), "day");
  if (days < 730) return plural(Math.floor(days / 30.44), "month");
  return plural(Math.floor(days / 365.25), "year");
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** AbCd…wxyz, for places where the full address is shown elsewhere. */
export function shortAddress(address: string): string {
  return address.length <= 12 ? address : `${address.slice(0, 4)}…${address.slice(-4)}`;
}
