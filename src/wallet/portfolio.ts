import { CoinGeckoError, type CoinGeckoClient } from "../coingecko/client.js";
import { num } from "../coingecko/normalize.js";
import type { RawWalletBalancesResponse, RawWalletPnlResponse } from "../coingecko/types.js";
import type { Verdict } from "../risk/types.js";
import type { Assessed } from "../service.js";
import { COINGECKO_ID, NATIVE_SOL_ADDRESS, SOL_DECIMALS, SOL_MINT } from "../solana/constants.js";
import type { SolanaRpc } from "../solana/rpc.js";
import { rawToNumber } from "../trade/amounts.js";

/**
 * What a wallet holds, valued in dollars, with a quick risk badge on the
 * biggest tokens.
 *
 * First choice is Coingecko's own wallet endpoint (Analyst plan):
 *   GET /onchain/wallets/{address}/balances?networks=solana
 * which returns the 50 largest holdings already priced. On the Demo plan, or if
 * that call fails, balances are read from a Solana RPC node (both token
 * programs) and priced with Coingecko's tokens/multi and simple/price.
 * Either way every price is Coingecko's and nothing is estimated: a token that
 * cannot be priced is shown as such and left out of the total.
 *
 * On the Analyst plan the same request round also asks
 *   GET /onchain/wallets/{address}/pnl?networks=solana
 * for what the wallet paid: an average buy price and the gain or loss for each
 * holding it bought through a swap, and the profit already taken by selling.
 * Tokens that arrived by transfer or airdrop have no buy price and get no
 * figure. If that call fails the portfolio is shown without it.
 */

/** Coingecko's picture of SOL. Native SOL is not a token, so no token record carries one. */
const SOL_IMAGE_URL = "https://coin-images.coingecko.com/coins/images/4128/large/solana.png";

export interface Holding {
  /** Mint address. Native SOL is given as the wrapped-SOL mint so it can be traded like any token. */
  mint: string;
  native: boolean;
  symbol: string | null;
  name: string | null;
  /** The token's picture, when the data source gives one (the wallet-balances endpoint does not). */
  imageUrl?: string | null;
  /** Units held, as a number for display. */
  amount: number | null;
  priceUsd: number | null;
  /** Null when the token could not be valued. */
  valueUsd: number | null;
  change24hPct: number | null;
  /** Gecko Guard's verdict, for the few biggest tokens only. */
  verdict: Verdict | null;
  /** Average price paid in the wallet's own swaps (Coingecko wallet profit and loss). Absent when it never bought the token in a swap. */
  avgBuyPriceUsd?: number | null;
  /** Gain or loss on what is held now: its value today minus the same amount at that buy price. */
  unrealizedPnlUsd?: number | null;
}

/** What the wallet's trading has made or lost, from Coingecko's wallet profit-and-loss data. */
export interface WalletPnl {
  /** Profit or loss already taken by selling, over every token the wallet has swapped. */
  realizedUsd: number | null;
  /** Gain or loss on the listed holdings that have a buy price, added up. Null when none has one. */
  unrealizedUsd: number | null;
  /** How many listed holdings have a buy price. */
  holdingsWithCost: number;
  /** How many different tokens the wallet has swapped. */
  tokensTraded: number;
}

export interface Portfolio {
  address: string;
  source: "coingecko_wallet" | "rpc";
  /** Value of everything that could be priced. Null when nothing could. */
  totalUsd: number | null;
  /** Largest first; holdings without a value last. */
  holdings: Holding[];
  /** How many different assets the wallet holds, including any not listed in `holdings`. */
  totalHoldings: number;
  /** How many listed holdings have no value. */
  unvalued: number;
  /** How many tokens got a risk badge. */
  badgesChecked: number;
  /** Profit and loss. Absent without the Analyst plan, when the call failed, or when the wallet has never swapped. */
  pnl?: WalletPnl | null;
  fetchedAt: string;
  /** Things the reader should know (a fallback was used, the list is cut short). */
  notes: string[];
}

export interface PortfolioOptions {
  /** Risk badges for the biggest tokens. Off for the voice path, where there is no time. */
  badges?: boolean;
  /** Profit and loss. On unless set to false. */
  pnl?: boolean;
}

export interface PortfolioServiceDeps {
  client: Pick<CoinGeckoClient, "getWalletBalances" | "getTokensMulti" | "getSimplePrice"> & Partial<Pick<CoinGeckoClient, "getWalletPnl">>;
  rpc: Pick<SolanaRpc, "getBalance" | "getTokenBalances">;
  /** The risk engine, by mint. */
  assess: (mint: string) => Promise<Assessed>;
  now?: () => number;
  /** How many tokens get a risk badge. Each one costs several Coingecko calls. */
  maxBadges?: number;
  /** How long a badge is reused. */
  badgeTtlMs?: number;
  /** How long the badge lookups may take in total before the portfolio is shown without the rest. */
  badgeBudgetMs?: number;
  onProblem?: (what: string, message: string) => void;
}

export const MAX_RISK_BADGES = 6;
/** Tokens worth less than this are not worth a risk lookup. */
const MIN_BADGE_VALUE_USD = 1;
/** RPC fallback: how many of a wallet's tokens are priced (one tokens/multi call on the Demo plan is 30). */
const MAX_FALLBACK_TOKENS = 60;

/** A holding's gain or loss is worth a line of its own once it is at least this share of the holding's value. Below that it is a stablecoin sitting still. */
const NOTABLE_PNL_SHARE = 0.01;

/** True when the holding has a buy price and its value has moved away from it enough to mention. */
export function hasNotablePnl(holding: Holding): holding is Holding & { avgBuyPriceUsd: number; unrealizedPnlUsd: number } {
  if (typeof holding.avgBuyPriceUsd !== "number" || typeof holding.unrealizedPnlUsd !== "number" || holding.valueUsd === null) return false;
  return Math.abs(holding.unrealizedPnlUsd) >= Math.abs(holding.valueUsd) * NOTABLE_PNL_SHARE;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function byValue(a: Holding, b: Holding): number {
  if (a.valueUsd === null && b.valueUsd === null) return 0;
  if (a.valueUsd === null) return 1;
  if (b.valueUsd === null) return -1;
  return b.valueUsd - a.valueUsd;
}

export class PortfolioService {
  private readonly now: () => number;
  private readonly maxBadges: number;
  private readonly badgeTtlMs: number;
  private readonly badgeBudgetMs: number;
  private readonly badges = new Map<string, { verdict: Verdict; expiresAt: number }>();

  constructor(private readonly deps: PortfolioServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.maxBadges = deps.maxBadges ?? MAX_RISK_BADGES;
    this.badgeTtlMs = deps.badgeTtlMs ?? 10 * 60_000;
    this.badgeBudgetMs = deps.badgeBudgetMs ?? 9_000;
  }

  async get(address: string, options: PortfolioOptions = {}): Promise<Portfolio> {
    let portfolio: Portfolio | null = null;
    let fallbackNote: string | null = null;
    // Asked alongside the balances, so it adds no waiting. A failure only means no profit-and-loss figures.
    const pnlRequest: Promise<RawWalletPnlResponse | null> =
      options.pnl !== false && this.deps.client.getWalletPnl
        ? this.deps.client.getWalletPnl(address).catch((err: unknown) => {
            this.deps.onProblem?.("wallet profit and loss", describe(err));
            return null;
          })
        : Promise.resolve(null);
    try {
      const res = await this.deps.client.getWalletBalances(address);
      if (res) portfolio = this.fromCoinGecko(address, res);
    } catch (err) {
      if (!(err instanceof CoinGeckoError)) throw err;
      this.deps.onProblem?.("wallet balances", describe(err));
      fallbackNote = "Coingecko's wallet data was not available just now, so balances were read from the Solana network instead.";
    }
    portfolio ??= await this.fromRpc(address, fallbackNote);
    this.addPnl(portfolio, await pnlRequest);
    if (options.badges !== false) await this.addBadges(portfolio);
    return portfolio;
  }

  private fromCoinGecko(address: string, res: RawWalletBalancesResponse): Portfolio {
    const attributes = res.data?.attributes;
    const holdings: Holding[] = [];
    for (const row of attributes?.balances ?? []) {
      if (row.network && row.network !== "solana") continue;
      if (!row.address) continue;
      const native = row.address === NATIVE_SOL_ADDRESS || row.token_type === "native";
      const amount = num(row.balance);
      if (amount !== null && amount <= 0) continue;
      holdings.push({
        mint: native ? SOL_MINT : row.address,
        native,
        symbol: row.symbol ?? null,
        name: row.name ?? null,
        ...(native ? { imageUrl: SOL_IMAGE_URL } : {}),
        amount,
        priceUsd: num(row.price_usd),
        valueUsd: num(row.value_usd),
        change24hPct: num(row.h24_price_change_percentage),
        verdict: null,
      });
    }
    holdings.sort(byValue);
    const totalHoldings = Math.max(holdings.length, attributes?.total_holdings ?? 0);
    const notes: string[] = [];
    if (totalHoldings > holdings.length) notes.push(`This wallet holds ${totalHoldings} different tokens. The ${holdings.length} largest by value are listed.`);
    return {
      address,
      source: "coingecko_wallet",
      totalUsd: num(attributes?.total_value_usd),
      holdings,
      totalHoldings,
      unvalued: holdings.filter((h) => h.valueUsd === null).length,
      badgesChecked: 0,
      fetchedAt: new Date(this.now()).toISOString(),
      notes,
    };
  }

  /**
   * Puts a buy price and a gain or loss on each holding the wallet bought in
   * a swap. The gain is today's value minus what the amount held now cost at
   * the wallet's average buy price. Coingecko's own `unrealized_pnl_usd` is
   * not used: it follows the swaps only, so for a wallet that also sends
   * tokens out it can show a loss many times what the holding ever cost
   * (seen live on 7 Dec 2026: a $2 holding with a $268 loss).
   */
  private addPnl(portfolio: Portfolio, res: RawWalletPnlResponse | null): void {
    const attributes = res?.data?.attributes;
    if (!attributes) return;
    const stats = new Map((attributes.token_stats ?? []).filter((t) => t.address && (!t.network || t.network === "solana")).map((t) => [t.address as string, t]));
    let unrealized = 0;
    let withCost = 0;
    for (const holding of portfolio.holdings) {
      if (holding.native || holding.valueUsd === null || holding.amount === null) continue;
      const stat = stats.get(holding.mint);
      const avgBuy = num(stat?.average_buy_price_usd);
      if (!stat || (stat.total_buy_count ?? 0) <= 0 || avgBuy === null || avgBuy <= 0) continue;
      const gain = holding.valueUsd - holding.amount * avgBuy;
      holding.avgBuyPriceUsd = avgBuy;
      holding.unrealizedPnlUsd = gain;
      unrealized += gain;
      withCost++;
    }
    const tokensTraded = Math.max(attributes.total_tokens ?? 0, stats.size);
    if (tokensTraded === 0) return;
    portfolio.pnl = { realizedUsd: num(attributes.total_realized_pnl_usd), unrealizedUsd: withCost > 0 ? unrealized : null, holdingsWithCost: withCost, tokensTraded };
  }

  private async fromRpc(address: string, fallbackNote: string | null): Promise<Portfolio> {
    const [lamports, tokens] = await Promise.all([this.deps.rpc.getBalance(address), this.deps.rpc.getTokenBalances(address)]);
    const held = tokens.filter((t) => t.amountRaw + t.frozenRaw > 0n);
    const priced = held.slice(0, MAX_FALLBACK_TOKENS);
    const notes: string[] = fallbackNote ? [fallbackNote] : [];
    if (held.length > priced.length) notes.push(`This wallet holds ${held.length} different tokens. Only the first ${priced.length} were priced.`);

    const [multiR, solR] = await Promise.allSettled([
      priced.length > 0 ? this.deps.client.getTokensMulti(priced.map((t) => t.mint)) : Promise.resolve({ data: [], included: [] }),
      this.deps.client.getSimplePrice([COINGECKO_ID.SOL], ["usd"]),
    ]);
    if (multiR.status === "rejected") {
      this.deps.onProblem?.("token prices", describe(multiR.reason));
      notes.push("Token prices could not be loaded, so tokens are listed without a value.");
    }
    if (solR.status === "rejected") this.deps.onProblem?.("SOL price", describe(solR.reason));
    const market = new Map((multiR.status === "fulfilled" ? (multiR.value.data ?? []) : []).map((t) => [t.attributes.address ?? "", t.attributes]));
    const solPrice = solR.status === "fulfilled" ? (solR.value[COINGECKO_ID.SOL]?.["usd"] ?? null) : null;

    const holdings: Holding[] = [];
    if (lamports > 0n) {
      const amount = rawToNumber(lamports, SOL_DECIMALS);
      holdings.push({
        mint: SOL_MINT,
        native: true,
        symbol: "SOL",
        name: "Solana",
        imageUrl: SOL_IMAGE_URL,
        amount,
        priceUsd: solPrice,
        valueUsd: solPrice === null ? null : amount * solPrice,
        change24hPct: null,
        verdict: null,
      });
    }
    for (const token of priced) {
      const info = market.get(token.mint);
      const amount = rawToNumber(token.amountRaw + token.frozenRaw, token.decimals);
      const price = num(info?.price_usd);
      holdings.push({
        mint: token.mint,
        native: false,
        symbol: info?.symbol ?? null,
        name: info?.name ?? null,
        imageUrl: info?.image_url ?? null,
        amount,
        priceUsd: price,
        valueUsd: price === null ? null : amount * price,
        change24hPct: null,
        verdict: null,
      });
    }
    holdings.sort(byValue);
    const valued = holdings.filter((h) => h.valueUsd !== null);
    return {
      address,
      source: "rpc",
      totalUsd: valued.length > 0 ? valued.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0) : null,
      holdings,
      totalHoldings: held.length + (lamports > 0n ? 1 : 0),
      unvalued: holdings.length - valued.length,
      badgesChecked: 0,
      fetchedAt: new Date(this.now()).toISOString(),
      notes,
    };
  }

  /**
   * Runs the risk engine on the few most valuable tokens (never on SOL itself),
   * in parallel, inside a time budget. A lookup that fails or is too slow just
   * leaves that row without a badge.
   */
  private async addBadges(portfolio: Portfolio): Promise<void> {
    const targets = portfolio.holdings.filter((h) => !h.native && h.valueUsd !== null && h.valueUsd >= MIN_BADGE_VALUE_USD).slice(0, this.maxBadges);
    if (targets.length === 0) return;
    const now = this.now();
    const lookups = targets.map(async (holding) => {
      const cached = this.badges.get(holding.mint);
      if (cached && cached.expiresAt > now) {
        holding.verdict = cached.verdict;
        return;
      }
      try {
        const { report } = await this.deps.assess(holding.mint);
        this.badges.set(holding.mint, { verdict: report.verdict, expiresAt: this.now() + this.badgeTtlMs });
        holding.verdict = report.verdict;
      } catch (err) {
        this.deps.onProblem?.("risk badge", describe(err));
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.badgeBudgetMs);
    });
    await Promise.race([Promise.allSettled(lookups), budget]);
    clearTimeout(timer);
    portfolio.badgesChecked = targets.filter((h) => h.verdict !== null).length;
    if (this.badges.size > 500) for (const [mint, badge] of this.badges) if (badge.expiresAt <= now) this.badges.delete(mint);
  }
}
