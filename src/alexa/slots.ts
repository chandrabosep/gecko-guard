import { getSlot, type HandlerInput } from "ask-sdk-core";
import type { Slot } from "ask-sdk-model";
import { isMintAddress } from "../resolve/classify.js";
import { speakable } from "./voice.js";

/**
 * Reading slots. A custom slot type is not an enumeration: Alexa passes
 * through whatever it heard, and entity resolution tells us whether that
 * matched one of our values (ER_SUCCESS_MATCH) or not.
 *
 * A slot can be resolved by two authorities: the values in the interaction
 * model, and the dynamic entities the skill sent this user (src/alexa/trending.ts).
 */

/** Dynamic entities answer under "amzn1.er-authority.echo-sdk.dynamic.<skill id>.<slot type>". */
const DYNAMIC_AUTHORITY_RE = /^amzn1\.er-authority\.echo-sdk\.dynamic\./;

function slotOf(input: HandlerInput, name: string): Slot | undefined {
  try {
    return getSlot(input.requestEnvelope, name) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The raw words Alexa heard for a slot. "?" is what Alexa sends when it heard nothing usable. */
export function rawSlot(input: HandlerInput, name: string): string | undefined {
  const value = slotOf(input, name)?.value?.trim();
  return value && value !== "?" ? value : undefined;
}

export interface ResolvedSlot {
  id: string;
  name: string;
  /** True when the match came from the dynamic entities, not from the interaction model. */
  dynamic: boolean;
}

/**
 * The value of ours that the words matched, if any. When the model and the
 * dynamic entities both matched, the dynamic one wins: it is today's list, and
 * for a token its id is one exact mint address.
 */
export function resolvedSlot(input: HandlerInput, name: string): ResolvedSlot | undefined {
  const authorities = slotOf(input, name)?.resolutions?.resolutionsPerAuthority ?? [];
  let fromModel: ResolvedSlot | undefined;
  for (const authority of authorities) {
    if (authority.status.code !== "ER_SUCCESS_MATCH") continue;
    const value = authority.values?.[0]?.value;
    if (!value?.name) continue;
    const match: ResolvedSlot = { id: value.id || value.name, name: value.name, dynamic: DYNAMIC_AUTHORITY_RE.test(authority.authority ?? "") };
    if (match.dynamic) return match;
    fromModel ??= match;
  }
  return fromModel;
}

/** AMAZON.NUMBER -> a positive finite number, or undefined. */
export function numberSlot(input: HandlerInput, name: string): number | undefined {
  const raw = rawSlot(input, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export interface SpokenToken {
  /** What to pass to the resolver, best guess first. */
  queries: string[];
  /** How to say it back, e.g. "bonk" or "dog wif hat". */
  spoken: string;
  /** How to write it, e.g. "BONK". */
  display: string;
}

const MAX_TOKEN_CHARS = 40;

/**
 * Cleans a heard-but-unmatched token name: "the b. o. n. k. coin" -> ["bonk"],
 * "token grass" -> ["grass", ...], "moo deng coin" -> ["moo deng", "moodeng",
 * "moodengcoin"]. Only reshapes what was said; never substitutes a different token.
 */
export function tokenFromSpeech(heard: string): SpokenToken | null {
  if (heard.trim().length > MAX_TOKEN_CHARS) return null;
  let text = heard.toLowerCase().replace(/\s+/g, " ").trim();
  // Spelled-out letters arrive as "b. o. n. k." or "b o n k".
  if (/^([a-z0-9]\.? )+[a-z0-9]\.?$/.test(text)) text = text.replace(/[. ]/g, "");
  text = speakable(text).replace(/[.,:;!?()]/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(/^(the|a|an|some|my) /, "").replace(/^(coin|token|crypto) (called|named) /, "");
  // The filler word comes after the name ("grass token") or before it ("token grass").
  const withoutSuffix = text.replace(/^(coin|token|crypto) /, "").replace(/ (coin|coins|token|tokens|crypto)$/, "");
  if (withoutSuffix === "") return null;

  const queries = new Set<string>([withoutSuffix]);
  if (withoutSuffix.includes(" ")) queries.add(withoutSuffix.replace(/ /g, ""));
  if (withoutSuffix !== text) {
    // "fart coin" is one name ("fartcoin") as often as it is "fart" plus a filler word.
    queries.add(text.replace(/ /g, ""));
  }
  return {
    queries: [...queries],
    spoken: withoutSuffix,
    display: withoutSuffix.includes(" ") ? withoutSuffix : withoutSuffix.toUpperCase(),
  };
}

/** What the skill knows about the ids of TOKEN slot values. Both are optional: without them a match is looked up by its name. */
export interface TokenLookups {
  /** The ticker of a CoinGecko coin id (the id of a value in the interaction model). */
  tickerOf?: ((coinId: string) => string | undefined) | undefined;
  /** The trending token behind a mint address (the id of a dynamic entity), while it is still cached. */
  trendingToken?: ((mint: string) => { symbol: string | null } | undefined) | undefined;
}

/**
 * The {token} slot as something to look up.
 *
 * A matched value carries an id that came from the CoinGecko API when the
 * value was generated:
 *   - a mint address (every dynamic entity, and a model value for a token
 *     CoinGecko does not list): that one token, looked up by address
 *   - a CoinGecko coin id (the other model values): its ticker goes through
 *     the resolver like anything typed, so look-alikes are still counted
 *   - a ticker in capitals: a model from before the values were generated
 * Words that matched nothing are cleaned up and looked up as heard.
 */
export function tokenSlot(input: HandlerInput, lookups: TokenLookups = {}, name = "token"): SpokenToken | null {
  const matched = resolvedSlot(input, name);
  if (matched) {
    const spoken = speakable(matched.name);
    if (isMintAddress(matched.id)) {
      const ticker = speakable(lookups.trendingToken?.(matched.id)?.symbol ?? "");
      return { queries: [matched.id], spoken: spoken || "that token", display: ticker ? ticker.toUpperCase() : spoken || "This token" };
    }
    const ticker = lookups.tickerOf?.(matched.id)?.trim().replace(/^\$+/, "");
    if (ticker && ticker.length <= MAX_TOKEN_CHARS) return { queries: [ticker.toLowerCase()], spoken: spoken || ticker.toLowerCase(), display: ticker.toUpperCase() };
    // A model built before the values were generated from the API used the ticker itself as the id ("BONK").
    if (/^[A-Z0-9]{1,12}$/.test(matched.id)) return { queries: [matched.id.toLowerCase()], spoken: spoken || matched.id.toLowerCase(), display: matched.id };
    // The coin list is not loaded, or does not know the id: the value's own name is the next best query.
    const byName = tokenFromSpeech(matched.name);
    if (byName) return byName;
  }
  const raw = rawSlot(input, name);
  return raw ? tokenFromSpeech(raw) : null;
}
