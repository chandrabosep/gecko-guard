import { silentLogger, type Logger } from "../logger.js";
import { COMMAND_WORDS, isBlockedName, isPronounceable } from "./tokenHints.js";

/**
 * The token the skill names when it shows how to ask ("for example: is Bonk
 * safe?"). No token name is typed into the skill: this one is read from the
 * CoinGecko API, as the largest coin in a category whose name is one plain
 * word that is easy to say, and it changes when the market does.
 *
 * Until the first fetch lands, or when CoinGecko cannot be reached, there is
 * no example and the skill words its hints without naming a token.
 */

/** CoinGecko's category of Solana meme coins: well known names, and no stablecoins or wrapped assets. */
export const EXAMPLE_CATEGORY = "solana-meme-coins";
/** How many of the category's largest coins are looked through for a sayable name. */
export const EXAMPLE_CANDIDATES = 25;
/** The largest coin in a category rarely changes; a few hours is fresh enough. */
export const EXAMPLE_TTL_MS = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

export interface ExampleCoin {
  name?: string | null;
}

/**
 * The first coin, in the order given, whose name is a single word of three to
 * ten letters that reads as a word and is not one of the skill's own commands.
 * The name is returned as CoinGecko writes it.
 */
export function pickExample(coins: readonly ExampleCoin[]): string | null {
  for (const coin of coins) {
    const name = coin.name?.trim() ?? "";
    if (!/^[A-Za-z]{3,10}$/.test(name)) continue;
    const word = name.toLowerCase();
    if (!isPronounceable(word) || isBlockedName(word) || COMMAND_WORDS.has(word)) continue;
    return name;
  }
  return null;
}

export interface ExampleTokenOptions {
  /** A category's coins, largest market cap first (GET /coins/markets). */
  fetchCoins: () => Promise<ExampleCoin[]>;
  ttlMs?: number;
  now?: () => number;
  logger?: Logger;
}

/**
 * Keeps the example ready. `name()` never waits for the network: a voice
 * response has a deadline. A name past its TTL is still served while a fresh
 * list is fetched in the background.
 */
export class ExampleToken {
  private current: { name: string | null; at: number } | null = null;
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

  /** Today's example, or null when there is none to give. */
  name(): string | null {
    const now = this.now();
    const age = this.current ? now - this.current.at : Number.POSITIVE_INFINITY;
    if (age >= this.ttlMs && (this.lastFailureAt === null || now - this.lastFailureAt >= RETRY_AFTER_FAILURE_MS)) void this.refresh();
    return this.current?.name ?? null;
  }

  /** Fetches the list now. Never rejects: resolves false when the fetch failed, and the previous example stays. */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.options
      .fetchCoins()
      .then((coins) => {
        this.current = { name: pickExample(coins), at: this.now() };
        this.lastFailureAt = null;
        this.logger.debug("alexa: example token refreshed", { example: this.current.name, coins: coins.length });
        return true;
      })
      .catch((err: unknown) => {
        this.lastFailureAt = this.now();
        this.logger.warn("alexa: could not refresh the example token", { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
        return false;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }
}
