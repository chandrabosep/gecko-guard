import { CoinGeckoError, type CoinGeckoClient } from "../coingecko/client.js";
import type { CoinIndex } from "../coingecko/coinIndex.js";
import { buildTokenFacts, entriesFromMulti, tokensFromPoolSearch, type MultiTokenEntry } from "../coingecko/normalize.js";
import type { RawTokenInfoResponse } from "../coingecko/types.js";
import { assessRisk } from "../risk/engine.js";
import { classifyInput } from "./classify.js";
import { rankScore, sortCandidates, type Candidate } from "./rank.js";

/**
 * Turns what the user typed into a token.
 *
 *   mint address        -> used directly
 *   ticker or name      -> ranked candidates, likely-real one first
 *
 * Call sequence for a ticker (docs/research/coingecko.md 3(b)):
 *   1. local coins/list index      Coingecko-listed Solana coins with that symbol/name (no API call)
 *   2. onchain/search/pools        unlisted tokens using the same symbol/name
 *   3. tokens/multi?include=top_pools   one call for every candidate's market data
 *   4. tokens/{mint}/info          only for the top few: holders, authorities
 */

export type Resolution =
  | { kind: "empty" }
  | { kind: "mint"; mint: string }
  | {
      kind: "candidates";
      query: string;
      top: Candidate;
      /** Every other token with this name, best first. Callers decide how many to show. */
      alternatives: Candidate[];
      /** Coingecko-listed coins on other chains that share the ticker. */
      otherChainCount: number;
      notes: string[];
    }
  | { kind: "not_found"; query: string; otherChainCount: number; notes: string[] };

export interface ResolverOptions {
  /** How many of the best stage-1 candidates get a token-info call. */
  enrichTop?: number;
  now?: () => Date;
}

type ResolverClient = Pick<CoinGeckoClient, "searchPools" | "getTokensMulti" | "getTokenInfo" | "multiTokenLimit">;

interface Working {
  entry: MultiTokenEntry;
  match: "symbol" | "name";
  info: RawTokenInfoResponse | null;
  enriched: boolean;
  candidate: Candidate;
}

export class TokenResolver {
  private readonly enrichTop: number;
  private readonly now: () => Date;

  constructor(
    private readonly client: ResolverClient,
    private readonly coinIndex: CoinIndex,
    options: ResolverOptions = {},
  ) {
    this.enrichTop = options.enrichTop ?? 5;
    this.now = options.now ?? (() => new Date());
  }

  async resolve(input: string): Promise<Resolution> {
    const classified = classifyInput(input);
    if (classified.kind === "empty") return { kind: "empty" };
    if (classified.kind === "mint") return { kind: "mint", mint: classified.mint };

    const query = classified.query;
    const notes: string[] = [];
    const matches = new Map<string, "symbol" | "name">();

    // 1. Coingecko-listed coins on Solana, from the local index.
    const indexReady = await this.coinIndex.ensureFresh();
    if (!indexReady) notes.push("Coingecko's coin list could not be loaded, so listed coins without active pools may be missing.");
    const local = this.coinIndex.find(query);
    for (const coin of local.solana) {
      matches.set(coin.mint, coin.symbol.toLowerCase() === query ? "symbol" : "name");
    }

    // 2. Anything trading on Solana under that symbol or name, listed or not.
    try {
      const search = await this.client.searchPools(query);
      for (const token of tokensFromPoolSearch(search)) {
        if (matches.has(token.mint)) continue;
        if (token.symbol?.trim().toLowerCase() === query) matches.set(token.mint, "symbol");
        else if (token.name?.trim().toLowerCase() === query) matches.set(token.mint, "name");
      }
    } catch (err) {
      // Without the index AND without search we know nothing: surface the real problem.
      if (matches.size === 0) throw err;
      if (!(err instanceof CoinGeckoError)) throw err;
      notes.push("Token search was unavailable, so unlisted tokens with this name are not shown.");
    }

    if (matches.size === 0) return { kind: "not_found", query, otherChainCount: local.otherChainCount, notes };

    // 3. Market data for all candidates in one call (listed coins first if we must cut).
    const mints = [...matches.keys()].slice(0, this.client.multiTokenLimit);
    const multi = await this.client.getTokensMulti(mints);
    const fetchedAt = this.now();

    const working: Working[] = entriesFromMulti(multi)
      .filter((entry) => matches.has(entry.mint))
      .map((entry) => {
        const match = matches.get(entry.mint) ?? "name";
        return { entry, match, info: null, enriched: false, candidate: this.build(entry, match, null, false, fetchedAt) };
      });

    if (working.length === 0) return { kind: "not_found", query, otherChainCount: local.otherChainCount, notes };

    // 4. Holders and authorities for the best few, then re-rank. If that pushes an
    //    unchecked token to the top, check it too: the first pick is always enriched.
    let ordered = sortWorking(working);
    await this.enrich(ordered.slice(0, this.enrichTop), fetchedAt);
    ordered = sortWorking(working);
    for (let guard = 0; guard < 3 && ordered[0] && !ordered[0].enriched; guard++) {
      await this.enrich([ordered[0]], fetchedAt);
      ordered = sortWorking(working);
    }

    const [top, ...rest] = ordered.map((w) => w.candidate);
    if (!top) return { kind: "not_found", query, otherChainCount: local.otherChainCount, notes };
    return {
      kind: "candidates",
      query,
      top,
      alternatives: rest,
      otherChainCount: local.otherChainCount,
      notes,
    };
  }

  private build(entry: MultiTokenEntry, match: "symbol" | "name", info: RawTokenInfoResponse | null, enriched: boolean, fetchedAt: Date): Candidate {
    const facts = buildTokenFacts({ mint: entry.mint, token: entry.token, topPools: entry.topPools, info, fetchedAt });
    // Onchain names are self-reported and often identical ("Pepe"). For listed
    // coins use Coingecko's reviewed name, which tells them apart ("Pepe on SOL").
    const listed = this.coinIndex.getByMint(entry.mint);
    if (listed && facts.coingeckoListed) {
      if (listed.name) facts.name = listed.name;
      if (listed.symbol) facts.symbol = listed.symbol.toUpperCase();
    }
    return { facts, match, enriched, rankScore: rankScore(facts, match), risk: assessRisk(facts) };
  }

  private async enrich(items: Working[], fetchedAt: Date): Promise<void> {
    const pending = items.filter((w) => !w.enriched);
    const results = await Promise.allSettled(pending.map((w) => this.client.getTokenInfo(w.entry.mint)));
    results.forEach((result, i) => {
      const item = pending[i];
      if (!item) return;
      // Mark as tried even on failure so we never loop on a broken token.
      item.enriched = true;
      item.info = result.status === "fulfilled" ? result.value : null;
      item.candidate = this.build(item.entry, item.match, item.info, item.info !== null, fetchedAt);
    });
  }
}

function sortWorking(items: Working[]): Working[] {
  const order = sortCandidates(items.map((w) => w.candidate));
  const byMint = new Map(items.map((w) => [w.entry.mint, w]));
  return order.map((c) => byMint.get(c.facts.mint)).filter((w): w is Working => w !== undefined);
}
