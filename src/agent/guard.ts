import type { Verdict } from "../risk/types.js";

/**
 * Post-check on what the agent wrote, before anyone sees it.
 *
 * The agent is told to state only numbers its tools returned this turn. This
 * file checks that it did: every number in the answer has to be found in that
 * turn's tool results or in the user's own message, give or take formatting
 * ("$1,312,345" / "$1.31M" / "1.3 million dollars") and rounding. It also
 * checks that a verdict emoji matches a verdict the risk engine returned this
 * turn, and that the answer does not recommend a trade or promise safety.
 *
 * Pure functions, no I/O.
 */

// ------------------------------------------------------------------ numbers

export interface NumberClaim {
  /** The number as written, e.g. "$1.3M", "12%", "130 thousand". */
  raw: string;
  value: number;
  /** Significant digits as written. Decides how much rounding is tolerated. */
  sig: number;
  /** A plain whole number with no $, %, K/M/B, "million" or "x" attached. */
  bare: boolean;
  percent: boolean;
}

const SCALE_WORDS: Record<string, number> = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const SCALE_LETTERS: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, t: 1e12 };

const NUMBER = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
/**
 * A number in running text. It may not touch a letter, digit, underscore or dot
 * on its left, which skips the digits inside names and addresses ("AI16Z",
 * "v1.2", a contract address).
 */
const CLAIM_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.])([$€£₹]\s?)?(${NUMBER})(?:\s?(thousand|million|billion|trillion)\b|(bn|[kmbt])(?![A-Za-z0-9])|\s?(%|percent\b)|(x)(?![A-Za-z0-9])|\s(cents?)\b)?`,
  "gi",
);
/** ISO dates and timestamps ("2026-12-04T16:00:00.000Z"). Their parts are dates, not figures. */
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g;
/** In source text every digit run counts, including those inside JSON keys such as "change_24h". */
const SOURCE_RE = new RegExp(
  String.raw`(${NUMBER})(?:e([+-]?\d+))?(?:\s?(thousand|million|billion|trillion)\b|(bn|[kmbt])(?![A-Za-z0-9]))?`,
  "gi",
);

/** Whole numbers that are everyday words rather than data: small counts, "24 hours", "12 words", "100%". */
const EVERYDAY = new Set([12, 24, 100]);
const SMALL_COUNT_MAX = 10;

function significantDigits(written: string, scaled: boolean): number {
  const plain = written.replace(/,/g, "");
  const [whole = "", fraction] = plain.split(".");
  if (fraction !== undefined) {
    const digits = `${whole}${fraction}`.replace(/^0+/, "");
    return Math.max(1, digits.length);
  }
  const trimmed = whole.replace(/^0+/, "");
  const withoutTrailingZeros = trimmed.replace(/0+$/, "");
  const sig = Math.max(1, withoutTrailingZeros.length);
  // "100" on its own is read as two digits ("about 100", not "50 to 150"); "2 million" stays one.
  return scaled ? sig : Math.max(sig, Math.min(2, trimmed.length));
}

/** Drops "1." / "2)" list markers at the start of a line so they are not read as data. */
function withoutListMarkers(text: string): string {
  return text.replace(/^[ \t]*\d{1,2}[.)](?=\s)/gm, " ");
}

/** Removes float noise from a scaled value: 129.7 * 1000 is 129700, not 129699.99999999999. */
function tidy(value: number): number {
  return Number(value.toPrecision(12));
}

/** Every number the text states, with its scale applied ("1.3M" -> 1300000). */
export function numberClaims(text: string): NumberClaim[] {
  const claims: NumberClaim[] = [];
  const source = withoutListMarkers(text);
  for (const m of source.matchAll(CLAIM_RE)) {
    const [raw, currency, written = "", scaleWord, scaleLetter, percent, times, cents] = m;
    const end = (m.index ?? 0) + raw.length;
    const next = source.charAt(end);
    // "24h", "7d", "5m": a unit glued to the number. A time window, not a figure.
    if (/[A-Za-z0-9_]/.test(next)) continue;
    // A lower-case m/b/t is only a scale after a currency sign ("$5m"); otherwise "5m" is five minutes.
    let letter = scaleLetter;
    if (letter && !currency && /^[mbt]$/.test(letter)) continue;
    if (letter) letter = letter.toLowerCase();
    const base = Number(written.replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    // "22 cents" is $0.22: the spoken form of a sub-dollar price.
    const scale = cents ? 0.01 : scaleWord ? SCALE_WORDS[scaleWord.toLowerCase()] : letter ? SCALE_LETTERS[letter] : undefined;
    const scaled = scale !== undefined;
    claims.push({
      raw: raw.trim(),
      value: tidy(base * (scale ?? 1)),
      sig: significantDigits(written, scaled),
      bare: !currency && !scaled && !percent && !times && !written.includes("."),
      percent: Boolean(percent),
    });
  }
  return claims;
}

export interface SourceNumbers {
  /** Figures: any claim may match these. */
  values: number[];
  /** Years, months and days taken from dates. Only a plain whole number ("December 15", "since 2024") may match these. */
  dateParts: number[];
}

/** Every number that appears anywhere in the source texts, read as liberally as possible. */
export function sourceNumbers(sources: readonly string[]): SourceNumbers {
  const values = new Set<number>();
  const dateParts = new Set<number>();
  for (const source of sources) {
    // Dates first: "2026-12-04" must not make "12%" or "$4" look like data.
    const text = source.replace(ISO_DATE_RE, (_match, year: string, month: string, day: string) => {
      for (const part of [year, month, day]) dateParts.add(Number(part));
      return " ";
    });
    for (const m of text.matchAll(SOURCE_RE)) {
      const [, written = "", exponent, scaleWord, scaleLetter] = m;
      const base = Number(written.replace(/,/g, ""));
      if (!Number.isFinite(base)) continue;
      if (exponent !== undefined) {
        values.add(base * 10 ** Number(exponent));
        continue;
      }
      const scale = scaleWord ? SCALE_WORDS[scaleWord.toLowerCase()] : scaleLetter ? SCALE_LETTERS[scaleLetter.toLowerCase()] : undefined;
      if (scale !== undefined) values.add(tidy(base * scale));
      // "$1.31M" is 1,310,000 and nothing else. A lower-case "5m" may be five minutes, so that one counts both ways.
      if (scale === undefined || (scaleLetter !== undefined && /^[mbt]$/.test(scaleLetter))) values.add(base);
    }
  }
  return { values: [...values], dateParts: [...dateParts] };
}

/** True when `claim` is `actual` as written, or `actual` rounded to the precision the claim was written with. */
function matches(claim: NumberClaim, actual: number): boolean {
  const a = Math.abs(claim.value);
  const b = Math.abs(actual);
  if (a === b) return true;
  if (a === 0 || b === 0) return false;
  const magnitude = Math.floor(Math.log10(a));
  const unit = 10 ** (magnitude - claim.sig + 1);
  return Math.abs(a - b) <= unit * 0.5 * (1 + 1e-9);
}

function isEveryday(claim: NumberClaim): boolean {
  if (claim.value === 0) return true;
  if (claim.bare && claim.value <= SMALL_COUNT_MAX) return true;
  if (claim.bare && EVERYDAY.has(claim.value)) return true;
  // "never 100% safe"
  return claim.percent && claim.value === 100;
}

/**
 * Numbers in `answer` that cannot be traced to `sources` (tool results and the
 * user's message), as written. Empty means the answer passes.
 */
export function unsupportedNumbers(answer: string, sources: readonly string[]): string[] {
  const allowed = sourceNumbers(sources);
  const missing: string[] = [];
  // A date written out in full is checked as a date, not digit by digit.
  const text = answer.replace(ISO_DATE_RE, (date) => (sources.some((source) => source.includes(date.slice(0, 10))) ? " " : date));
  for (const claim of numberClaims(text)) {
    if (isEveryday(claim)) continue;
    if (allowed.values.some((value) => matches(claim, value))) continue;
    if (claim.bare && allowed.dateParts.includes(claim.value)) continue;
    if (!missing.includes(claim.raw)) missing.push(claim.raw);
  }
  return missing;
}

// ----------------------------------------------------------------- verdicts

const VERDICT_EMOJI: ReadonlyArray<readonly [string, Verdict]> = [
  ["🟢", "green"],
  ["🟡", "yellow"],
  ["🔴", "red"],
];

/** Verdict emoji in the answer that no risk-engine result from this turn backs up. */
export function unsupportedVerdicts(answer: string, reported: ReadonlySet<Verdict>): string[] {
  return VERDICT_EMOJI.filter(([emoji, verdict]) => answer.includes(emoji) && !reported.has(verdict)).map(([emoji]) => emoji);
}

// ------------------------------------------------------------------- advice

/** "not", "never", "can't", "whether"… up to three words before the phrase: the phrase is being denied, not said. */
const NEGATED_RE = /(?:\b(?:no|not|never|nothing|none|without|cannot|whether|if|nor|neither|isn't|aren't|can't|won't|doesn't|don't|wouldn't)|n't)\W+(?:[\w'’%]+\W+){0,3}$/i;

const ADVICE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bguarantee(?:d|s)?\b/gi,
  /\b(?:you should|i recommend|i'd recommend|i would recommend|i suggest|i'd suggest|my advice is to|go ahead and)\s+(?:definitely\s+|probably\s+|just\s+)?(?:buy|sell|invest|ape|hold)\w*/gi,
  /\b(?:buy|sell)\s+(?:it\s+)?(?:right\s+)?now\b/gi,
  /\b(?:a|an)\s+(?:good|great|strong|solid|safe|smart)\s+(?:buy|investment|bet)\b/gi,
  /\b(?:is|it's|it is|are|looks|seems)\s+(?:totally\s+|completely\s+|perfectly\s+|definitely\s+)?safe\b(?!\s+to\s+say)/gi,
  /\b(?:risk[- ]free|can't lose|cannot lose|sure thing|will (?:definitely |certainly )?(?:go up|moon|pump|double))\b/gi,
];

/** Phrases that read as a trade recommendation, a price promise, or a promise of safety. */
export function advicePhrases(answer: string): string[] {
  const text = answer.replace(/[’]/g, "'");
  const found: string[] = [];
  for (const pattern of ADVICE_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 60), m.index ?? 0);
      if (NEGATED_RE.test(before)) continue;
      const phrase = m[0].trim();
      if (!found.includes(phrase)) found.push(phrase);
    }
  }
  return found;
}

// -------------------------------------------------------------------- check

export interface AnswerCheckInput {
  answer: string;
  /** Raw text of every tool result returned this turn. */
  toolResults: readonly string[];
  /** The user's message this turn. Numbers the user gave may be repeated back. */
  userText: string;
  /** Verdicts the risk engine reported this turn. */
  verdicts: ReadonlySet<Verdict>;
}

export interface AnswerCheck {
  ok: boolean;
  numbers: string[];
  verdicts: string[];
  advice: string[];
}

export function checkAnswer(input: AnswerCheckInput): AnswerCheck {
  const numbers = unsupportedNumbers(input.answer, [...input.toolResults, input.userText]);
  const verdicts = unsupportedVerdicts(input.answer, input.verdicts);
  const advice = advicePhrases(input.answer);
  return { ok: numbers.length === 0 && verdicts.length === 0 && advice.length === 0, numbers, verdicts, advice };
}

/** What to tell the model when its draft failed the check. Sent once; a second failure ends in the fallback reply. */
export function correctionNote(check: AnswerCheck): string {
  const lines = ["[Automatic check by Gecko Guard, not written by the user] Your draft was not sent because:"];
  if (check.numbers.length > 0) {
    lines.push(
      `- These numbers are not in any tool result from this turn or in the user's message: ${check.numbers.join(", ")}. ` +
        "Use only figures a tool returned this turn (rounding is fine, calculating new ones is not). Call a tool if you need the figure, or leave it out.",
    );
  }
  if (check.verdicts.length > 0) {
    lines.push(
      `- It shows a verdict (${check.verdicts.join(" ")}) that check_token or compare_tokens did not report this turn. ` +
        "Call the tool for that token, or leave the verdict out.",
    );
  }
  if (check.advice.length > 0) {
    lines.push(
      `- It reads as advice or a promise: ${check.advice.map((p) => `"${p}"`).join(", ")}. ` +
        "Do not recommend buying, selling or holding, and do not promise safety or a price.",
    );
  }
  lines.push("Write the answer again for the user. Do not mention this check.");
  return lines.join("\n");
}

/** One line for logs. */
export function describeCheck(check: AnswerCheck): string {
  const parts: string[] = [];
  if (check.numbers.length > 0) parts.push(`numbers not in tool results: ${check.numbers.join(", ")}`);
  if (check.verdicts.length > 0) parts.push(`verdict not reported by the engine: ${check.verdicts.join(" ")}`);
  if (check.advice.length > 0) parts.push(`advice or promise: ${check.advice.join("; ")}`);
  return parts.join(" | ");
}
