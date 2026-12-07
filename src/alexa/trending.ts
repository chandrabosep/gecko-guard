import type { dialog } from "ask-sdk-model";
import { silentLogger, type Logger } from "../logger.js";
import { isMintAddress } from "../resolve/classify.js";
import { buildSlotValues, countForms } from "./tokenHints.js";

/**
 * Today's trending Solana tokens as Alexa dynamic entities.
 *
 * The TOKEN slot values in the interaction model are fixed when the model is
 * built. A token that started trending this morning is not among them, so
 * Alexa has to guess at its name. A `Dialog.UpdateDynamicEntities` directive
 * adds values to an existing slot type for one user, without a rebuild: the
 * skill sends the current trending list at the start of each session.
 *
 * Amazon's rules (Use Dynamic Entities for Customized Interactions, read 5 Dec 2026):
 *   - the slot type must already exist in the interaction model
 *   - values plus synonyms, over all slot types, may not exceed 100; over that
 *     the service answers 403 and none of them load
 *   - they last 30 minutes for that user, and REPLACE swaps the whole set
 *   - a match comes back under its own authority,
 *     amzn1.er-authority.echo-sdk.dynamic.<skill id>.TOKEN, beside the static one
 *
 * Each value's id is the token's mint address, so a match names one exact
 * token and is looked up by address, not by a name that copycats share.
 */

export const TOKEN_SLOT_TYPE = "TOKEN";
/** Alexa's limit on dynamic entities, counted as values plus synonyms. */
export const DYNAMIC_ENTITY_LIMIT = 100;
/** Synonyms per trending token before the limit is shared out. */
export const DYNAMIC_SYNONYMS_PER_TOKEN = 4;
/** How long a fetched list is served before it is fetched again. */
export const TRENDING_TTL_MS = 15 * 60_000;
/** A list older than this is not "today's trending" any more and is not sent. */
export const TRENDING_MAX_AGE_MS = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;

export interface TrendingToken {
  mint: string;
  symbol: string | null;
  name: string | null;
  /** The token's picture, for the trending card on a screen. */
  imageUrl?: string | null;
}

/** The directive for a list of trending tokens, most trending first. null when none of them can be said. */
export function dynamicEntitiesDirective(tokens: readonly TrendingToken[]): dialog.DynamicEntitiesDirective | null {
  const sources = tokens.filter((token) => isMintAddress(token.mint)).map((token, rank) => ({ id: token.mint, symbol: token.symbol, name: token.name, rank }));
  const values = buildSlotValues(sources, { budget: DYNAMIC_ENTITY_LIMIT, maxSynonyms: DYNAMIC_SYNONYMS_PER_TOKEN });
  if (values.length === 0) return null;
  return { type: "Dialog.UpdateDynamicEntities", updateBehavior: "REPLACE", types: [{ name: TOKEN_SLOT_TYPE, values }] };
}

export interface TrendingEntitiesOptions {
  /** The trending tokens right now, most trending first (the base tokens of Coingecko's trending Solana pools). */
  fetchTokens: () => Promise<TrendingToken[]>;
  ttlMs?: number;
  maxAgeMs?: number;
  now?: () => number;
  logger?: Logger;
}

interface Snapshot {
  directive: dialog.DynamicEntitiesDirective | null;
  tokens: Map<string, TrendingToken>;
  at: number;
}

/**
 * Keeps the directive ready. `directive()` never waits for the network: a
 * voice response has a deadline, and recognition hints are not worth a
 * millisecond of it. With nothing cached it returns null and fetches in the
 * background, so the next session gets the list.
 */
export class TrendingEntities {
  private snapshot: Snapshot | null = null;
  private refreshing: Promise<boolean> | null = null;
  private lastFailureAt: number | null = null;
  private readonly ttlMs: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly logger: Logger;

  constructor(private readonly options: TrendingEntitiesOptions) {
    this.ttlMs = options.ttlMs ?? TRENDING_TTL_MS;
    this.maxAgeMs = Math.max(this.ttlMs, options.maxAgeMs ?? TRENDING_MAX_AGE_MS);
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? silentLogger;
  }

  /**
   * The directive to attach, or null to send none this time. A list past its
   * TTL is still served while a fresh one is fetched in the background.
   */
  directive(): dialog.DynamicEntitiesDirective | null {
    const now = this.now();
    const age = this.snapshot ? now - this.snapshot.at : Number.POSITIVE_INFINITY;
    if (age >= this.ttlMs && (this.lastFailureAt === null || now - this.lastFailureAt >= RETRY_AFTER_FAILURE_MS)) void this.refresh();
    return this.snapshot && age < this.maxAgeMs ? this.snapshot.directive : null;
  }

  /** The trending token a dynamic entity was built from, while it is still in the cached list. */
  token(mint: string): TrendingToken | undefined {
    return this.snapshot?.tokens.get(mint);
  }

  /** Fetches the list now. Never rejects: resolves false when the fetch failed, and the previous list stays. */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.options
      .fetchTokens()
      .then((tokens) => {
        const directive = dynamicEntitiesDirective(tokens);
        this.snapshot = { directive, tokens: new Map(tokens.map((token) => [token.mint, token])), at: this.now() };
        this.lastFailureAt = null;
        const values = directive?.types?.[0]?.values ?? [];
        this.logger.debug("alexa: trending tokens refreshed", { tokens: tokens.length, values: values.length, entities: countForms(values) });
        return true;
      })
      .catch((err: unknown) => {
        this.lastFailureAt = this.now();
        this.logger.warn("alexa: could not refresh trending tokens", { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
        return false;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }
}
