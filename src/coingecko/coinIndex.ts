import type { RawCoinListEntry } from "./types.js";

/**
 * Local index over GET /coins/list?include_platform=true, refreshed daily.
 * Answers, with no API call at request time:
 *   - mint  -> CoinGecko coin
 *   - ticker or exact name -> CoinGecko-listed coins that have a Solana mint
 *   - CoinGecko coin id -> its ticker (any chain)
 *   - how many listed coins on OTHER chains share the ticker
 */

export interface ListedCoin {
  id: string;
  symbol: string;
  name: string;
  /** Solana mint address. */
  mint: string;
}

export interface CoinIndexLookup {
  /** CoinGecko-listed coins on Solana whose symbol or name equals the query. */
  solana: ListedCoin[];
  /** Listed coins with the same symbol that have no Solana mint. */
  otherChainCount: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class CoinIndex {
  private byMint = new Map<string, ListedCoin>();
  private bySymbol = new Map<string, ListedCoin[]>();
  private byName = new Map<string, ListedCoin[]>();
  private otherChainSymbolCount = new Map<string, number>();
  private symbolById = new Map<string, string>();
  private loadedAt: number | null = null;
  private loading: Promise<void> | null = null;
  private lastFailureAt: number | null = null;

  constructor(
    private readonly fetchList: () => Promise<RawCoinListEntry[]>,
    private readonly options: { refreshMs?: number; retryAfterFailureMs?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  get isLoaded(): boolean {
    return this.loadedAt !== null;
  }

  get solanaCoinCount(): number {
    return this.byMint.size;
  }

  /** Replace the index contents. Exposed for tests and for a preloaded list. */
  load(entries: RawCoinListEntry[]): void {
    const byMint = new Map<string, ListedCoin>();
    const bySymbol = new Map<string, ListedCoin[]>();
    const byName = new Map<string, ListedCoin[]>();
    const other = new Map<string, number>();
    const symbolById = new Map<string, string>();

    for (const entry of entries) {
      if (!entry || typeof entry.id !== "string") continue;
      const symbol = (entry.symbol ?? "").trim();
      if (symbol) symbolById.set(entry.id, symbol);
      const name = (entry.name ?? "").trim();
      const mint = entry.platforms?.["solana"]?.trim();
      const symbolKey = symbol.toLowerCase();
      if (!mint) {
        if (symbolKey) other.set(symbolKey, (other.get(symbolKey) ?? 0) + 1);
        continue;
      }
      const coin: ListedCoin = { id: entry.id, symbol, name, mint };
      byMint.set(mint, coin);
      if (symbolKey) push(bySymbol, symbolKey, coin);
      const nameKey = name.toLowerCase();
      if (nameKey) push(byName, nameKey, coin);
    }

    this.byMint = byMint;
    this.bySymbol = bySymbol;
    this.byName = byName;
    this.otherChainSymbolCount = other;
    this.symbolById = symbolById;
    this.loadedAt = this.now();
  }

  /**
   * Make sure the index is loaded and less than a day old. Never throws: on a
   * failed refresh the previous index (possibly empty) stays in use and the
   * method returns false.
   */
  async ensureFresh(): Promise<boolean> {
    const refreshMs = this.options.refreshMs ?? DAY_MS;
    const retryMs = this.options.retryAfterFailureMs ?? 60_000;
    const now = this.now();
    if (this.loadedAt !== null && now - this.loadedAt < refreshMs) return true;
    if (this.lastFailureAt !== null && now - this.lastFailureAt < retryMs) return this.isLoaded;

    this.loading ??= this.fetchList()
      .then((entries) => {
        if (!Array.isArray(entries)) throw new Error("coins/list did not return an array");
        this.load(entries);
        this.lastFailureAt = null;
      })
      .catch(() => {
        this.lastFailureAt = this.now();
      })
      .finally(() => {
        this.loading = null;
      });
    await this.loading;
    return this.loadedAt !== null && this.now() - this.loadedAt < refreshMs;
  }

  getByMint(mint: string): ListedCoin | undefined {
    return this.byMint.get(mint);
  }

  /** The ticker of a CoinGecko coin id, whichever chain the coin is on. undefined for an unknown id or before the list has loaded. */
  symbolOf(coinId: string): string | undefined {
    return this.symbolById.get(coinId);
  }

  /** Exact (case-insensitive) match on symbol or on name. */
  find(query: string): CoinIndexLookup {
    const key = query.trim().toLowerCase();
    const seen = new Set<string>();
    const solana: ListedCoin[] = [];
    for (const coin of [...(this.bySymbol.get(key) ?? []), ...(this.byName.get(key) ?? [])]) {
      if (seen.has(coin.mint)) continue;
      seen.add(coin.mint);
      solana.push(coin);
    }
    return { solana, otherChainCount: this.otherChainSymbolCount.get(key) ?? 0 };
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
