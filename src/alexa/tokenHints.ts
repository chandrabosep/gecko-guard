import { QUESTION_CARRIERS } from "./questions.js";
import { GENERIC_REPORT_WORDS } from "./slots.js";

/**
 * Speech-recognition hints for the Alexa TOKEN slot, derived from CoinGecko API data.
 *
 * A custom slot type is a list of things people might say. It does not decide
 * which token gets checked (every lookup goes to the CoinGecko API when it is
 * asked for); it only helps Alexa hear "dogwifhat" instead of "dog with hat".
 * So nothing here is typed by hand: a token's name and ticker come from the
 * API, and the ways of saying them are worked out by the rules below.
 *
 * Used twice:
 *   - scripts/sync-alexa-tokens.ts writes the values into the interaction models
 *   - src/alexa/trending.ts builds the dynamic entities sent at the start of a session
 *
 * Pure functions, no I/O.
 */

export interface HintSource {
  /** CoinGecko coin id, or the Solana mint address of a token CoinGecko does not list. */
  id: string;
  symbol?: string | null;
  name?: string | null;
  /** Lower = better known. When two tokens would be said the same way, the lower one keeps the words. */
  rank: number;
  /** Ways of saying it that no rule can derive from the name or ticker (alexa/token-pronunciations.json). */
  aliases?: readonly string[];
}

/** One value of a custom slot type, as the interaction model and Dialog.UpdateDynamicEntities both write it. */
export interface SlotValue {
  id: string;
  name: { value: string; synonyms: string[] };
}

/** Alexa: at most 140 characters in a slot value or synonym. Ours stay far below, because nobody says a 140-character name. */
export const MAX_FORM_CHARS = 100;
export const MAX_FORM_WORDS = 12;
/** "bonk coin" is worth having; "blackrock usd institutional digital liquidity fund coin" is not. */
const MAX_WORDS_FOR_SUFFIX = 4;
const DEFAULT_MAX_SYNONYMS = 10;

/** What a value or synonym may look like: lower-case words, an apostrophe inside a word, a period after a spelled letter. */
export const SLOT_FORM_RE = /^[a-z]+('[a-z]+)?\.?( [a-z]+('[a-z]+)?\.?)*$/;
/** A slot value id cannot contain spaces. CoinGecko ids and mint addresses fit this. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Words the skill's own phrases start with or are built from. A token called
 * "Send", "Link" or "Me" must not be a bare slot value, or Alexa would file
 * "send the report" under the token slot. It stays reachable as "send coin".
 * The sync script adds every word of the model's sample utterances to this.
 */
export const COMMAND_WORDS: ReadonlySet<string> = new Set([
  ...["a", "about", "again", "alexa", "all", "an", "and", "ask", "buy", "bye", "cancel", "check", "code", "coin", "coins", "connect", "crypto"],
  ...["exit", "gecko", "goodbye", "guard", "half", "help", "home", "i", "it", "link", "me", "my", "no", "of", "okay", "open", "pair", "phone"],
  ...["portfolio", "question", "quit", "repeat", "report", "safe", "scam", "sell", "send", "stop", "telegram", "thanks", "the", "to", "token"],
  ...["tokens", "wallet", "yes"],
  // "send the report", "send that list": words the skill reads as "what was just said", never as a token (src/alexa/slots.ts).
  ...GENERIC_REPORT_WORDS,
  // The words questions start with ("what", "is", "tell me", ...): each has a catch-all intent of its own.
  ...Object.values(QUESTION_CARRIERS).flatMap((carrier) => carrier.split(" ").filter((word) => word !== "")),
]);

/**
 * Names that are not put into a voice model, wherever they come from. Trending
 * lists carry tokens named to shock, and a slot value is something Alexa may
 * say back.
 */
const BLOCKED_NAME_RE = /nigg|fagg|\bfag\b|\bkike|\bchink|\bspic\b|trann|retard|\brape|rapist|hitler|\bnazi|\bcunt|whore|\bpedo|\bkkk\b/i;

export function isBlockedName(text: string): boolean {
  return BLOCKED_NAME_RE.test(text);
}

// ------------------------------------------------------------------ numbers

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function belowThousand(value: number): string[] {
  const words: string[] = [];
  let n = value;
  if (n >= 100) {
    words.push(ONES[Math.floor(n / 100)] ?? "", "hundred");
    n %= 100;
  }
  if (n >= 20) {
    words.push(TENS[Math.floor(n / 10)] ?? "");
    n %= 10;
  }
  if (n > 0) words.push(ONES[n] ?? "");
  return words;
}

/**
 * Digits as words: "16" -> "sixteen", "6900" -> "six thousand nine hundred".
 * A leading zero or more than nine digits is read digit by digit ("007" -> "zero zero seven").
 */
export function numberWords(digits: string): string {
  if (!/^\d+$/.test(digits)) return "";
  if (digits.length > 9 || (digits.length > 1 && digits.startsWith("0"))) return [...digits].map((d) => ONES[Number(d)] ?? "").join(" ");
  const n = Number(digits);
  if (n === 0) return "zero";
  const words: string[] = [];
  const millions = Math.floor(n / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1_000);
  if (millions > 0) words.push(...belowThousand(millions), "million");
  if (thousands > 0) words.push(...belowThousand(thousands), "thousand");
  words.push(...belowThousand(n % 1_000));
  return words.join(" ");
}

// -------------------------------------------------------------- spoken form

/** Latin letters that Unicode decomposition leaves alone. */
const LATIN_FOLD: Record<string, string> = { ø: "o", Ø: "O", æ: "ae", Æ: "AE", œ: "oe", Œ: "OE", ß: "ss", đ: "d", Đ: "D", ł: "l", Ł: "L" };
const SYMBOL_WORDS: Record<string, string> = { "&": " and ", "+": " plus ", "@": " at ", "%": " percent " };
/** Marks a letter that was written as an initial ("U.S."), so it is spelled whatever the letter is. */
const SPELLED = "\u0001";
const VOWEL_RE = /[aeiouy]/;
/** Longer than this, a run of letters is a word however odd it looks. */
const MAX_SPELLED_LETTERS = 5;

const spell = (letters: string): string[] => [...letters].map((letter) => `${letter}.`);

/**
 * A name the way it is said, in the characters Alexa accepts for a slot value:
 * lower-case words, no digits, no symbols.
 *
 *   "Pump.fun" -> "pump dot fun"          "ai16z" -> "ai sixteen z."
 *   "Hims & Hers Health" -> "hims and hers health"
 *   "Jupiter Perps LP" -> "jupiter perps l. p."   (two capitals are initials, in a mixed-case name or without a vowel)
 *   "Coinbase Wrapped BTC" -> "coinbase wrapped b. t. c."   (three to five letters and no vowel: it can only be spelled)
 *   "Société" -> "societe"; emoji and scripts with no Latin form are dropped.
 *
 * `splitCamel` also breaks words at a capital: "deBridge" -> "de bridge".
 * null when nothing sayable is left, or when it is too long to be a name.
 */
export function spokenForm(text: string, options: { splitCamel?: boolean } = {}): string | null {
  let s = text.replace(/https?:\/\/\S+/gi, " ");
  s = s.replace(/[øØæÆœŒßđĐłŁ]/g, (c) => LATIN_FOLD[c] ?? c);
  s = s.normalize("NFKD").replace(/\p{M}+/gu, "");
  s = s.replace(/[‘’ʼ`´]/g, "'");
  const hasLowerCase = /[a-z]/.test(s);

  // Initials written with periods: "U.S." and "A.I" are letters to spell, not words joined by "dot".
  s = s.replace(/(?<![A-Za-z0-9.])(?:(?:[A-Za-z]\.){2,}|[A-Za-z](?:\.[A-Za-z])+)(?![A-Za-z0-9])/g, (initials) => {
    const letters = [...initials.replace(/\./g, "")];
    return ` ${letters.map((letter) => `${letter}${SPELLED}`).join(" ")} `;
  });
  s = s.replace(/[&+@%]/g, (c) => SYMBOL_WORDS[c] ?? " ");
  s = s.replace(/(\d)\.(?=\d)/g, "$1 point ").replace(/([A-Za-z0-9])\.(?=[A-Za-z0-9])/g, "$1 dot ");
  if (options.splitCamel) s = s.replace(/([a-z])([A-Z])/g, "$1 $2");
  s = s.replace(/[^A-Za-z0-9'\u0001]+/g, " ").trim();
  if (s === "") return null;

  const words: string[] = [];
  for (const chunk of s.split(" ")) {
    const pieces = chunk.match(/[A-Za-z']+\u0001?|\d+/g) ?? [];
    for (const piece of pieces) {
      if (/^\d+$/.test(piece)) {
        words.push(...numberWords(piece).split(" "));
        continue;
      }
      if (piece.endsWith(SPELLED)) {
        words.push(...spell(piece.slice(0, -1).replace(/'/g, "").toLowerCase()));
        continue;
      }
      // An apostrophe only survives inside a word, once: "dog's".
      let word = piece.replace(/^'+|'+$/g, "");
      if (word.includes("'") && !/^[A-Za-z]+'[A-Za-z]+$/.test(word)) word = word.replace(/'/g, "");
      if (word === "") continue;
      const lower = word.toLowerCase();
      if (lower.includes("'")) words.push(lower);
      else if (lower.length === 1) words.push(pieces.length === 1 && (lower === "a" || lower === "i") ? lower : `${lower}.`);
      else if (lower.length === 2 && word === word.toUpperCase() && (hasLowerCase || !VOWEL_RE.test(lower))) words.push(...spell(lower));
      else if (lower.length >= 3 && lower.length <= MAX_SPELLED_LETTERS && !VOWEL_RE.test(lower)) words.push(...spell(lower));
      else words.push(lower);
    }
  }
  const form = words.filter((word) => word !== "").join(" ");
  if (form === "" || words.length > MAX_FORM_WORDS || form.length > MAX_FORM_CHARS || !SLOT_FORM_RE.test(form)) return null;
  return form;
}

// ------------------------------------------------------------------ tickers

/** Two consonants an English word can start with. "jt" (JTO) and "pn" (PNUT) are not among them. */
const ONSETS = new Set("bl br ch cl cr dr dw fl fr gh gl gn gr kl kn kr ph pl pr qu sc sh sk sl sm sn sp sq st sw th tr tw wh wr".split(" "));
/** Three consonants in a row that English does say ("cards", "world"). "sdc" (USDC) and "wlf" (WLFI) are not among them. */
const CLUSTERS = new Set(
  "chr sch scr shr spl spr str thr phr cts fts lch lds lks lms lps lth lts mps mpt nch nct nds ngs nks nth nts pts rch rds rks rld rms rns rps rsh rst rth rts sts tch ght".split(" "),
);
const badOnset = (letters: string): boolean => {
  const onset = /^[^aeiouy]{2}/.exec(letters)?.[0];
  return onset !== undefined && !ONSETS.has(onset);
};

/** Could someone read these letters out as a word? A rough test: a vowel, a sayable start, no impossible run of consonants. */
export function isPronounceable(letters: string): boolean {
  if (!VOWEL_RE.test(letters) || badOnset(letters)) return false;
  for (const run of letters.match(/[^aeiouy]{3,}/g) ?? []) {
    for (let i = 0; i + 3 <= run.length; i++) if (!CLUSTERS.has(run.slice(i, i + 3))) return false;
  }
  return true;
}

/**
 * How a ticker is said. Spelling is only added where it is how people would
 * say it, written the way Alexa writes spelled letters:
 *
 *   reads as a word           "wif", "bonk"                  the word, no spelling
 *   one or two letters        "w.", "m. e."                  spelled only: as a bare word it would collide with ordinary speech
 *   no vowel                  "j. l. p.", "w. b. t. c."      spelled only
 *   a letter, then a word     "m. sol", "p. nut"             the word and that reading (four letters)
 *   short and unsayable       "j. t. o.", "u. s. d. c."      the word and its spelling (up to four letters)
 *
 * A ticker with digits or symbols is written out: "ai16z" -> "ai sixteen z.".
 */
export function tickerForms(symbol: string | null | undefined): { word: string | null; spelled: string | null } {
  const lower = (symbol ?? "").trim().replace(/^\$+/, "").toLowerCase();
  if (lower === "") return { word: null, spelled: null };
  if (!/^[a-z]+$/.test(lower)) return { word: spokenForm(lower.toUpperCase()), spelled: null };
  if (lower.length <= 2) return { word: null, spelled: spell(lower).join(" ") };
  if (!VOWEL_RE.test(lower)) return lower.length <= MAX_SPELLED_LETTERS ? { word: null, spelled: spell(lower).join(" ") } : { word: lower, spelled: null };
  if (isPronounceable(lower)) return { word: lower, spelled: null };
  const rest = lower.slice(1);
  if (lower.length === 4 && badOnset(lower) && isPronounceable(rest)) return { word: lower, spelled: `${lower.charAt(0)}. ${rest}` };
  return { word: lower, spelled: lower.length <= 4 ? spell(lower).join(" ") : null };
}

// -------------------------------------------------------------------- forms

/**
 * Every way of saying one token, most useful first. The first is the slot
 * value, the rest are its synonyms:
 *
 *   the name ("dogwifhat"), the ticker ("wif") or its spelling ("j. t. o."),
 *   pronunciation aliases, the name split at capitals ("de bridge") or before
 *   "coin" ("fart coin"), the name with its bracketed part, and the name and
 *   ticker followed by "coin" and "token".
 */
export function hintForms(source: Pick<HintSource, "name" | "symbol" | "aliases">): string[] {
  const forms: string[] = [];
  const add = (form: string | null | undefined): void => {
    if (form && SLOT_FORM_RE.test(form) && form.length <= MAX_FORM_CHARS && !forms.includes(form)) forms.push(form);
  };

  const name = (source.name ?? "").trim();
  // "Frax (prev. FXS)" is said "frax"; "Wrapped Ethereum (Sollet)" is said "wrapped ethereum".
  const plain = name.replace(/\s*\([^)]*\)/g, " ").trim();
  const base = spokenForm(plain) ?? spokenForm(name);
  const ticker = tickerForms(source.symbol);

  add(base);
  add(ticker.word);
  add(ticker.spelled);
  for (const alias of source.aliases ?? []) add(alias.trim().toLowerCase());
  add(spokenForm(plain, { splitCamel: true }));
  add(base?.replace(/\b([a-z]{3,})coin\b/g, "$1 coin"));
  add(spokenForm(name));
  for (const word of [base, ticker.word && /^[a-z]+$/.test(ticker.word) ? ticker.word : null]) {
    if (!word || word.split(" ").length > MAX_WORDS_FOR_SUFFIX) continue;
    const last = word.split(" ").at(-1) ?? "";
    if (/^(coin|token)s?$/.test(last)) continue;
    if (!last.endsWith("coin")) add(`${word} coin`);
    if (!last.endsWith("token")) add(`${word} token`);
  }
  return forms;
}

function isReserved(form: string, reserved: ReadonlySet<string>): boolean {
  return !form.includes(" ") && reserved.has(form.replace(/\.$/, ""));
}

/** Plain code-unit order: the same on every machine, whatever its locale. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface BuildOptions {
  /** Bare words that may not be a value or synonym. Default: COMMAND_WORDS. */
  reserved?: ReadonlySet<string>;
  /** Synonyms kept per value. */
  maxSynonyms?: number;
  /**
   * Cap on values plus synonyms together (Alexa counts dynamic entities that
   * way). Every token keeps its value before any token gets a synonym; the
   * least known tokens are dropped if even the values do not fit.
   */
  budget?: number;
}

/**
 * Slot values for a list of tokens.
 *
 * No two values share a spoken form: the better-known token (lower `rank`)
 * keeps it, and a token left with nothing to say is dropped. The result is
 * sorted by id and depends only on the input, not on its order, so a
 * regenerated model file differs only where the data did.
 */
export function buildSlotValues(sources: readonly HintSource[], options: BuildOptions = {}): SlotValue[] {
  const reserved = options.reserved ?? COMMAND_WORDS;
  const maxSynonyms = Math.max(0, options.maxSynonyms ?? DEFAULT_MAX_SYNONYMS);
  const ordered = [...sources].sort((a, b) => a.rank - b.rank || byCodeUnit(a.id, b.id));

  const claimed = new Set<string>();
  const ids = new Set<string>();
  let drafts: Array<{ id: string; forms: string[] }> = [];
  for (const source of ordered) {
    if (!ID_RE.test(source.id) || ids.has(source.id)) continue;
    if (isBlockedName(`${source.name ?? ""} ${source.symbol ?? ""}`)) continue;
    const forms = hintForms(source)
      .filter((form) => !claimed.has(form) && !isReserved(form, reserved) && !isBlockedName(form))
      .slice(0, 1 + maxSynonyms);
    if (forms.length === 0) continue;
    ids.add(source.id);
    for (const form of forms) claimed.add(form);
    drafts.push({ id: source.id, forms });
  }

  if (options.budget !== undefined) {
    const budget = Math.max(0, Math.floor(options.budget));
    drafts = drafts.slice(0, budget);
    const keep = drafts.map(() => 1);
    let total = drafts.length;
    for (let grew = true; grew && total < budget; ) {
      grew = false;
      for (let i = 0; i < drafts.length && total < budget; i++) {
        if ((keep[i] ?? 0) >= (drafts[i]?.forms.length ?? 0)) continue;
        keep[i] = (keep[i] ?? 0) + 1;
        total++;
        grew = true;
      }
    }
    drafts = drafts.map((draft, i) => ({ id: draft.id, forms: draft.forms.slice(0, keep[i]) }));
  }

  return drafts
    .map(({ id, forms }) => ({ id, name: { value: forms[0] ?? "", synonyms: forms.slice(1) } }))
    .sort((a, b) => byCodeUnit(a.id, b.id));
}

/** Values plus synonyms: the number Alexa's dynamic-entity limit is counted in. */
export function countForms(values: ReadonlyArray<{ name: { synonyms?: readonly string[] } }>): number {
  return values.reduce((sum, value) => sum + 1 + (value.name.synonyms?.length ?? 0), 0);
}
