import { getSlot, type HandlerInput } from "ask-sdk-core";
import type { Slot } from "ask-sdk-model";
import { speakable } from "./voice.js";

/**
 * Reading slots. A custom slot type is not an enumeration: Alexa passes
 * through whatever it heard, and entity resolution tells us whether that
 * matched one of our values (ER_SUCCESS_MATCH) or not.
 */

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

/** The value from our own slot type that the words matched, if any. */
export function resolvedSlot(input: HandlerInput, name: string): { id: string; name: string } | undefined {
  const authorities = slotOf(input, name)?.resolutions?.resolutionsPerAuthority ?? [];
  for (const authority of authorities) {
    if (authority.status.code !== "ER_SUCCESS_MATCH") continue;
    const value = authority.values?.[0]?.value;
    if (value?.name) return { id: value.id || value.name, name: value.name };
  }
  return undefined;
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

/** The {token} slot: our canonical ticker when Alexa matched one, otherwise the cleaned-up words. */
export function tokenSlot(input: HandlerInput, name = "token"): SpokenToken | null {
  const matched = resolvedSlot(input, name);
  if (matched) {
    const spoken = speakable(matched.name) || matched.id.toLowerCase();
    return { queries: [matched.id.toLowerCase()], spoken, display: matched.id.toUpperCase() };
  }
  const raw = rawSlot(input, name);
  return raw ? tokenFromSpeech(raw) : null;
}
