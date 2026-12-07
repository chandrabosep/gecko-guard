import { silentLogger, type Logger } from "../logger.js";
import { COMMAND_WORDS, isBlockedName, isPronounceable } from "./tokenHints.js";

/**
 * The tokens the skill names when it shows how to ask ("for example: is Bonk
 * safe?"). No token name is typed into the skill: these are read from the
 * Coingecko API, as the largest coins in a category whose names are one plain
 * word that is easy to say, and they change when the market does. The skill
 * takes a different one each time (src/alexa/suggest.ts), so a hint is not the
 * same sentence twice.
 *
 * Until the first fetch lands, or when Coingecko cannot be reached, there are
 * none and the skill words its hints without naming a token.
 */

/** Coingecko's category of Solana meme coins: well known names, and no stablecoins or wrapped assets. */
export const EXAMPLE_CATEGORY = "solana-meme-coins";
/** How many of the category's largest coins are looked through for sayable names. */
export const EXAMPLE_CANDIDATES = 40;
/** How many names are kept to take turns. */
export const EXAMPLE_NAMES = 8;
/** The largest coin in a category rarely changes; a few hours is fresh enough. */
export const EXAMPLE_TTL_MS = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

export interface ExampleCoin {
  name?: string | null;
}

/**
 * The first `max` coins, in the order given, whose name is a single word of
 * three to ten letters that reads as a word and is not one of the skill's own
 * commands. Each name is returned once, as Coingecko writes it.
 */
export function pickExamples(coins: readonly ExampleCoin[], max = EXAMPLE_NAMES): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const coin of coins) {
    if (names.length >= max) break;
    const name = coin.name?.trim() ?? "";
    if (!/^[A-Za-z]{3,10}$/.test(name)) continue;
    const word = name.toLowerCase();
    if (seen.has(word) || !isPronounceable(word) || isBlockedName(word) || COMMAND_WORDS.has(word)) continue;
    seen.add(word);
    names.push(name);
  }
  return names;
}

export interface ExampleTokenOptions {
  /** A category's coins, largest market cap first (GET /coins/markets). */
  fetchCoins: () => Promise<ExampleCoin[]>;
  ttlMs?: number;
  now?: () => number;
  logger?: Logger;
}

/**
 * Keeps the examples ready. `names()` never waits for the network: a voice
 * response has a deadline. A list past its TTL is still served while a fresh
 * one is fetched in the background.
 */
export class ExampleToken {
  private current: { names: string[]; at: number } | null = null;
  private refreshing: Promise<boolean> | null = null;
  private lastFailureAt: number | null = null;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly logger: Logger;

  constructor(private readonly options: ExampleTokenOptions) {
    this.ttlMs = options.ttlMs ?? EXAMPLE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? silentLogger;
  }

  /** Today's examples, largest coin first. Empty when there are none to give. */
  names(): readonly string[] {
    const now = this.now();
    const age = this.current ? now - this.current.at : Number.POSITIVE_INFINITY;
    if (age >= this.ttlMs && (this.lastFailureAt === null || now - this.lastFailureAt >= RETRY_AFTER_FAILURE_MS)) void this.refresh();
    return this.current?.names ?? [];
  }

  /** Fetches the list now. Never rejects: resolves false when the fetch failed, and the previous list stays. */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.options
      .fetchCoins()
      .then((coins) => {
        this.current = { names: pickExamples(coins), at: this.now() };
        this.lastFailureAt = null;
        this.logger.debug("alexa: example tokens refreshed", { examples: this.current.names, coins: coins.length });
        return true;
      })
      .catch((err: unknown) => {
        this.lastFailureAt = this.now();
        this.logger.warn("alexa: could not refresh the example tokens", { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
        return false;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }
}
