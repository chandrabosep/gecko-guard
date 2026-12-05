import { randomBytes } from "node:crypto";
import type { CoinGeckoClient } from "../coingecko/client.js";
import { silentLogger, type Logger } from "../logger.js";
import type { Assessed, GeckoGuard, LookupResult } from "../service.js";
import { BASE_ASSETS, SOL_MINT, USDC_MINT, type BaseAsset } from "../solana/constants.js";
import { JupiterError, type JupiterClient, type JupiterExecuteResult, type JupiterOrder } from "../solana/jupiter.js";
import { RpcError, type SolanaRpc } from "../solana/rpc.js";
import { isFullySigned, isSignedBy, parseTransaction, sameBytes, transactionSignature, type ParsedTransaction } from "../solana/tx.js";
import type { WalletStore } from "../wallet/store.js";
import { TicketBook } from "../wallet/tickets.js";
import { formatTokenAmount, moneyToRaw, portionOf, rawToNumber, toRaw } from "./amounts.js";
import {
  DEFAULT_LIMITS,
  FIAT,
  isFiat,
  type Conversion,
  type FiatCode,
  type QuoteView,
  type TradeAsset,
  type TradeLimits,
  type TradeOrigin,
  type TradePlan,
  type TradeRequest,
  type TradeResult,
  type TradeRisk,
} from "./types.js";

/**
 * Buying and selling, without ever holding a key.
 *
 *   prepare  resolve the token, run the risk engine, turn the stated amount
 *            into an exact input amount (CoinGecko rates), apply the limits,
 *            take a Jupiter quote. The result is a plan with a one-time token.
 *   order    when the user taps "approve" on the sign page: a FRESH Jupiter
 *            order for their wallet (a swap transaction is only valid for
 *            about a minute), checked against the same limits.
 *   submit   the transaction comes back signed by the wallet. Its signature is
 *            verified, then Jupiter lands it (/execute). If Jupiter will not
 *            take it, it is sent through our own RPC node instead.
 *
 * The server builds nothing and signs nothing: Jupiter builds the transaction
 * for the user's wallet, the wallet signs it after showing the user what it
 * does, and the server only carries bytes between the two.
 */

export const TRADE_TTL_MS = 10 * 60_000;
/** How many fresh quotes one approval link may ask for (each is a Jupiter call). */
export const MAX_ORDERS_PER_PLAN = 8;
/** If the fresh quote pays out this much less than the card showed, the sign page asks again before the wallet opens. */
export const PRICE_MOVE_TOLERANCE_BPS = 200;
/**
 * The dollar limit is applied to CoinGecko's valuation, exactly. Jupiter values
 * the same trade from its own prices, so its figure is allowed this much above
 * the limit before the trade is refused on that count as well.
 */
export const CAP_CROSSCHECK_FACTOR = 1.05;
/** Left in the wallet when someone sells "all" of their SOL: fees and token-account deposits need it. */
export const SOL_SELL_RESERVE_LAMPORTS = 10_000_000n;
/** A signed swap is a little over 1 KB. Anything far larger is not one. */
const MAX_SIGNED_TX_BYTES = 4_096;
const MAX_CONCERNS = 3;

export type Refusal =
  | { code: "no_token" }
  | { code: "no_amount" }
  | { code: "token_not_found"; query: string }
  | { code: "lookup_failed" }
  /** The wallet's balance could not be read, so a sale cannot be sized. */
  | { code: "balance_unavailable" }
  | { code: "same_asset" }
  | { code: "token_details" }
  /** CoinGecko has no price for the token, so the amount cannot be converted. */
  | { code: "no_price"; symbol: string }
  /** Neither CoinGecko nor Jupiter could value the trade, so it cannot be checked against the limit. */
  | { code: "no_value" }
  | { code: "no_balance"; symbol: string }
  | { code: "insufficient_balance"; symbol: string; have: string; want: string }
  | { code: "amount_too_small" }
  | { code: "over_cap"; valueUsd: number; capUsd: number }
  | { code: "price_impact"; pct: number | null; maxPct: number }
  | { code: "slippage"; bps: number; maxBps: number }
  /** Jupiter says the wallet cannot pay for this swap. */
  | { code: "insufficient_funds"; symbol: string }
  | { code: "insufficient_sol" }
  | { code: "no_route"; reason: string | null }
  | { code: "quote_unavailable" };

export type PrepareOutcome =
  | { kind: "card"; plan: TradePlan }
  | { kind: "needs_wallet"; reason: "none" | "watch_only" }
  | { kind: "refused"; refusal: Refusal };

export type OrderFailure =
  | "unknown_link"
  | "already_used"
  | "cancelled"
  | "wrong_wallet"
  | "risk_not_acknowledged"
  | "too_many_quotes"
  | "busy"
  | "refused";

export type OrderOutcome =
  | { ok: true; plan: TradePlan; transaction: string; quote: QuoteView; moved: boolean }
  | { ok: false; code: OrderFailure; plan: TradePlan | null; refusal?: Refusal };

export type SubmitFailure = "unknown_link" | "already_used" | "cancelled" | "no_order" | "bad_transaction" | "wrong_signer" | "expired";

export type SubmitOutcome = { ok: true; plan: TradePlan; result: TradeResult } | { ok: false; code: SubmitFailure; plan: TradePlan | null };

export interface TradeServiceDeps {
  guard: Pick<GeckoGuard, "lookup" | "assess">;
  client: Pick<CoinGeckoClient, "getSimplePrice" | "getToken">;
  jupiter: Pick<JupiterClient, "order" | "execute">;
  rpc: Pick<SolanaRpc, "getBalance" | "getTokenBalances" | "getBlockHeight" | "sendRawTransaction" | "confirm">;
  wallets: Pick<WalletStore, "get">;
  limits?: Partial<TradeLimits>;
  ttlMs?: number;
  now?: () => number;
  randomToken?: () => string;
  logger?: Logger;
}

type Assessment = Assessed;

interface Prices {
  /** Price of one SOL / one USDC in each currency asked for, straight from CoinGecko. */
  SOL: Partial<Record<string, number>>;
  USDC: Partial<Record<string, number>>;
}

const SOL_NAMES = new Set(["sol", "solana", "wsol", "wrapped sol", "wrapped solana"]);

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function baseAsset(asset: BaseAsset): TradeAsset {
  const a = BASE_ASSETS[asset];
  return { mint: a.mint, symbol: a.symbol, name: asset === "SOL" ? "Solana" : "USD Coin", decimals: a.decimals };
}

function baseOfMint(mint: string): BaseAsset | null {
  return mint === SOL_MINT ? "SOL" : mint === USDC_MINT ? "USDC" : null;
}

/** Plain-English reason a swap did not go through, from Jupiter's /execute result code. */
export function executeFailureReason(code: number | null, error: string | null): string {
  if (code === null) return error ? `Jupiter could not complete the swap (${error.slice(0, 120)}).` : "Jupiter could not complete the swap.";
  if (code === 6001 || code === 6017) return "The price moved more than the slippage limit allowed, so the swap cancelled itself. Nothing was swapped.";
  if (code > 0) return `The swap was rejected on-chain (program error ${code}). Nothing was swapped.`;
  switch (code) {
    case -1:
      return "Jupiter no longer had this quote. It was approved too late.";
    case -2:
    case -3:
    case -1002:
    case -1003:
      return "Jupiter did not accept the signed transaction.";
    case -1000:
    case -2000:
      return "The swap did not land on the network.";
    case -1004:
    case -1005:
    case -2003:
      return "The approval came too late and the quote had expired. Nothing was swapped.";
    case -2004:
      return "The market maker rejected the swap. Nothing was swapped.";
    default:
      return `Jupiter could not complete the swap (code ${code}).`;
  }
}

export class TradeService {
  readonly limits: TradeLimits;
  readonly ttlMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly plans: TicketBook<TradePlan>;
  private readonly tokenById = new Map<string, string>();
  private readonly building = new Set<string>();
  private resultListener: ((plan: TradePlan, result: TradeResult) => void | Promise<void>) | null = null;

  constructor(private readonly deps: TradeServiceDeps) {
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.ttlMs = deps.ttlMs ?? TRADE_TTL_MS;
    this.logger = deps.logger ?? silentLogger;
    this.now = deps.now ?? Date.now;
    this.plans = new TicketBook<TradePlan>({ ttlMs: this.ttlMs, now: this.now, ...(deps.randomToken ? { randomToken: deps.randomToken } : {}) });
  }

  /** Runs after a signed trade has been sent, whatever the outcome (the bot posts it to the chat). */
  onResult(listener: (plan: TradePlan, result: TradeResult) => void | Promise<void>): void {
    this.resultListener = listener;
  }

  // ------------------------------------------------------------------ prepare

  /**
   * Turns a request into a plan with a live quote, or says why not. Never
   * builds a transaction and never moves anything.
   */
  async prepare(chatId: number, request: TradeRequest, origin: TradeOrigin = "telegram"): Promise<PrepareOutcome> {
    const wallet = await this.deps.wallets.get(chatId);
    if (!wallet) return { kind: "needs_wallet", reason: "none" };
    if (wallet.mode !== "signed") return { kind: "needs_wallet", reason: "watch_only" };

    const refuse = (refusal: Refusal): PrepareOutcome => ({ kind: "refused", refusal });
    const query = request.token.trim();
    if (query === "") return refuse({ code: "no_token" });
    if (request.amount === null || request.unit === null || !Number.isFinite(request.amount) || request.amount <= 0) return refuse({ code: "no_amount" });
    if (request.side === "buy" && request.unit === "PERCENT") return refuse({ code: "no_amount" });
    const amount = request.amount;
    const unit = request.unit;

    // --- which token ---------------------------------------------------------
    let target: TradeAsset;
    let assessment: Assessment | null = null;
    let sellBalance: { amountRaw: bigint; decimals: number } | null = null;

    if (SOL_NAMES.has(query.toLowerCase()) || query === SOL_MINT) {
      target = baseAsset("SOL");
      if (request.side === "sell") {
        let lamports: bigint;
        try {
          lamports = await this.deps.rpc.getBalance(wallet.address);
        } catch (err) {
          this.logger.warn("trade: balance read failed", { error: describe(err) });
          return refuse({ code: "balance_unavailable" });
        }
        const spendable = lamports > SOL_SELL_RESERVE_LAMPORTS ? lamports - SOL_SELL_RESERVE_LAMPORTS : 0n;
        if (spendable === 0n) return refuse({ code: "no_balance", symbol: "SOL" });
        sellBalance = { amountRaw: spendable, decimals: target.decimals };
      }
    } else {
      let found: LookupResult;
      try {
        found = await this.deps.guard.lookup(query);
      } catch (err) {
        this.logger.warn("trade: token lookup failed", { error: describe(err) });
        return refuse({ code: "lookup_failed" });
      }
      if (found.kind === "empty") return refuse({ code: "no_token" });
      if (found.kind === "not_found") return refuse({ code: "token_not_found", query: found.query });
      assessment = found.assessed;

      if (request.side === "sell") {
        // Sell what the wallet actually holds: of the tokens with this name, the most established one it has.
        let held: Awaited<ReturnType<SolanaRpc["getTokenBalances"]>>;
        try {
          held = await this.deps.rpc.getTokenBalances(wallet.address);
        } catch (err) {
          this.logger.warn("trade: balance read failed", { error: describe(err) });
          return refuse({ code: "balance_unavailable" });
        }
        const balances = new Map(held.map((b) => [b.mint, b]));
        const mints = [assessment.facts.mint, ...found.ranked.map((c) => c.facts.mint)];
        const mint = mints.find((m) => (balances.get(m)?.amountRaw ?? 0n) > 0n);
        const balance = mint ? balances.get(mint) : undefined;
        if (!mint || !balance) return refuse({ code: "no_balance", symbol: assessment.facts.symbol ?? query });
        if (mint !== assessment.facts.mint) {
          try {
            assessment = await this.deps.guard.assess(mint);
          } catch (err) {
            this.logger.warn("trade: assessment of the held token failed", { error: describe(err) });
            return refuse({ code: "lookup_failed" });
          }
        }
        sellBalance = { amountRaw: balance.amountRaw, decimals: balance.decimals };
      }

      const { facts } = assessment;
      const base = baseOfMint(facts.mint);
      let decimals = sellBalance?.decimals ?? (base ? BASE_ASSETS[base].decimals : null);
      if (decimals === null) {
        try {
          const token = await this.deps.client.getToken(facts.mint);
          decimals = typeof token?.data?.attributes.decimals === "number" ? token.data.attributes.decimals : null;
        } catch (err) {
          this.logger.warn("trade: token details failed", { error: describe(err) });
        }
      }
      if (decimals === null || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return refuse({ code: "token_details" });
      target = { mint: facts.mint, symbol: facts.symbol ?? "token", name: facts.name, decimals };
    }

    // --- what it is paid with, or paid out in ---------------------------------
    // "buy 0.1 SOL of BONK" pays with SOL: an amount stated in SOL or USDC names what is paid.
    let counter: BaseAsset =
      request.side === "buy" && (unit === "SOL" || unit === "USDC") && BASE_ASSETS[unit].mint !== target.mint ? unit : (request.counter ?? "SOL");
    if (BASE_ASSETS[counter].mint === target.mint) counter = counter === "SOL" ? "USDC" : "SOL";
    const counterAsset = baseAsset(counter);
    const input = request.side === "buy" ? counterAsset : target;
    const output = request.side === "buy" ? target : counterAsset;
    if (input.mint === output.mint) return refuse({ code: "same_asset" });

    // --- CoinGecko rates -------------------------------------------------------
    const fiat: FiatCode | null = isFiat(unit) ? unit : null;
    let prices: Prices;
    try {
      const raw = await this.deps.client.getSimplePrice(
        [BASE_ASSETS.SOL.coingeckoId, BASE_ASSETS.USDC.coingeckoId],
        ["usd", ...(fiat && fiat !== "USD" ? [FIAT[fiat].vs] : [])],
      );
      prices = { SOL: clean(raw[BASE_ASSETS.SOL.coingeckoId]), USDC: clean(raw[BASE_ASSETS.USDC.coingeckoId]) };
    } catch (err) {
      this.logger.warn("trade: price lookup failed", { error: describe(err) });
      return refuse({ code: "quote_unavailable" });
    }
    const tokenPriceUsd = baseOfMint(target.mint) ? (prices[baseOfMint(target.mint) as BaseAsset]["usd"] ?? null) : (assessment?.facts.priceUsd ?? null);

    // --- the exact amount that leaves the wallet -------------------------------
    let amountRaw: bigint | null;
    let conversion: Conversion;
    let estimateUsd: number | null;

    if (request.side === "buy") {
      const payUsd = prices[counter]["usd"] ?? null;
      if (fiat) {
        const rate = prices[counter][FIAT[fiat].vs] ?? null;
        if (rate === null) return refuse({ code: "no_price", symbol: counter });
        amountRaw = moneyToRaw(amount, rate, input.decimals);
        conversion = { kind: "fiat_to_asset", fiat, amount, asset: counter, assetPriceInFiat: rate };
      } else if (unit !== counter) {
        // "buy 1000 BONK" (or "buy 0.5 SOL", paid in USDC): a number of tokens, priced in dollars.
        if (tokenPriceUsd === null || payUsd === null) return refuse({ code: "no_price", symbol: tokenPriceUsd === null ? target.symbol : counter });
        amountRaw = moneyToRaw(amount * tokenPriceUsd, payUsd, input.decimals);
        conversion = { kind: "tokens_to_asset", tokens: amount, tokenSymbol: target.symbol, tokenPriceUsd, asset: counter, assetPriceUsd: payUsd };
      } else {
        // SOL or USDC: the amount is already in the asset that pays.
        amountRaw = toRaw(amount, input.decimals);
        conversion = { kind: "direct" };
      }
      estimateUsd = amountRaw !== null && payUsd !== null ? rawToNumber(amountRaw, input.decimals) * payUsd : null;
    } else {
      const balance = sellBalance;
      if (!balance) return refuse({ code: "no_balance", symbol: target.symbol });
      if (unit === "PERCENT") {
        if (amount > 100) return refuse({ code: "no_amount" });
        amountRaw = portionOf(balance.amountRaw, amount);
        conversion = { kind: "portion", percent: amount, balanceRaw: balance.amountRaw };
      } else if (unit === "TOKEN" || BASE_ASSETS[unit as BaseAsset]?.mint === target.mint) {
        amountRaw = toRaw(amount, target.decimals);
        conversion = { kind: "direct" };
      } else {
        // A value: "sell $5 of BONK", "sell 500 rupees of BONK", "sell 0.1 SOL of BONK".
        let usdValue: number | null;
        if (fiat === "USD") usdValue = amount;
        else if (fiat) {
          // Cross rate through SOL: both numbers come from the same CoinGecko answer.
          const solInFiat = prices.SOL[FIAT[fiat].vs] ?? null;
          const solInUsd = prices.SOL["usd"] ?? null;
          usdValue = solInFiat !== null && solInUsd !== null ? (amount / solInFiat) * solInUsd : null;
        } else {
          const unitUsd = prices[unit as BaseAsset]["usd"] ?? null;
          usdValue = unitUsd === null ? null : amount * unitUsd;
        }
        if (usdValue === null) return refuse({ code: "no_price", symbol: fiat ?? unit });
        if (tokenPriceUsd === null) return refuse({ code: "no_price", symbol: target.symbol });
        amountRaw = moneyToRaw(usdValue, tokenPriceUsd, target.decimals);
        conversion = { kind: "value_to_tokens", unit: (fiat ?? unit) as FiatCode | BaseAsset, amount, usdValue, tokenSymbol: target.symbol, tokenPriceUsd };
      }
      if (amountRaw !== null && amountRaw > balance.amountRaw) {
        return refuse({
          code: "insufficient_balance",
          symbol: target.symbol,
          have: formatTokenAmount(balance.amountRaw, target.decimals),
          want: formatTokenAmount(amountRaw, target.decimals),
        });
      }
      estimateUsd = amountRaw !== null && tokenPriceUsd !== null ? rawToNumber(amountRaw, target.decimals) * tokenPriceUsd : null;
    }
    if (amountRaw === null || amountRaw <= 0n) return refuse({ code: "amount_too_small" });

    // --- limits, before Jupiter is even asked ----------------------------------
    if (estimateUsd !== null && estimateUsd > this.limits.maxTradeUsd) {
      return refuse({ code: "over_cap", valueUsd: estimateUsd, capUsd: this.limits.maxTradeUsd });
    }

    // --- risk: every buy is checked by the engine -------------------------------
    const risk = assessment ? riskOf(assessment) : null;
    const riskAckRequired = request.side === "buy" && risk?.verdict === "red";

    // --- a live quote for this wallet -------------------------------------------
    let order: JupiterOrder;
    try {
      order = await this.fetchOrder(input.mint, output.mint, amountRaw, wallet.address);
    } catch (err) {
      return refuse(this.quoteError(err));
    }
    const problem = this.checkOrder(order, { inputMint: input.mint, outputMint: output.mint, amountRaw, estimateUsd, inputSymbol: input.symbol });
    if (problem) return refuse(problem);

    const now = this.now();
    const plan: TradePlan = {
      id: randomBytes(9).toString("base64url"),
      token: "",
      chatId,
      wallet: wallet.address,
      origin,
      side: request.side,
      target,
      input,
      output,
      amountRaw,
      conversion,
      estimateUsd,
      quote: quoteView(order, now),
      risk,
      riskAckRequired,
      riskAcked: false,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.ttlMs,
      ordersBuilt: 0,
      liveOrder: null,
      result: null,
      cardMessageId: null,
    };
    const ticket = this.plans.issue(plan);
    plan.token = ticket.token;
    plan.expiresAt = ticket.expiresAt;
    this.tokenById.set(plan.id, plan.token);
    this.forgetOldIds();
    this.logger.info("trade: card prepared", { side: plan.side, origin, verdict: risk?.verdict ?? "none", ackRequired: riskAckRequired });
    return { kind: "card", plan };
  }

  // -------------------------------------------------------------- plan access

  /** The plan behind an approval link, or null when the link is unknown or has expired. */
  byToken(token: string): TradePlan | null {
    return this.plans.peek(token)?.value ?? null;
  }

  /** The plan behind a Telegram button. Only the chat it was made for can reach it. */
  byId(chatId: number, id: string): TradePlan | null {
    const token = this.tokenById.get(id);
    const plan = token ? this.byToken(token) : null;
    return plan && plan.chatId === chatId ? plan : null;
  }

  /** "I understand the risk": releases the approval link of a red-token buy. */
  acknowledgeRisk(chatId: number, id: string): TradePlan | null {
    const plan = this.byId(chatId, id);
    if (!plan || plan.status !== "pending") return null;
    plan.riskAcked = true;
    return plan;
  }

  cancel(chatId: number, id: string): TradePlan | null {
    const plan = this.byId(chatId, id);
    return plan ? this.cancelPlan(plan) : null;
  }

  cancelByToken(token: string): TradePlan | null {
    const plan = this.byToken(token);
    return plan ? this.cancelPlan(plan) : null;
  }

  private cancelPlan(plan: TradePlan): TradePlan | null {
    if (plan.status !== "pending") return null;
    plan.status = "cancelled";
    plan.liveOrder = null;
    return plan;
  }

  // -------------------------------------------------------------------- order

  /**
   * A fresh Jupiter order for the wallet that opened the approval link. Only
   * the wallet the plan was prepared for gets a transaction, and only for the
   * mints and amount stored in the plan: nothing the page sends can change them.
   */
  async order(token: string, account: string): Promise<OrderOutcome> {
    const plan = this.byToken(token);
    if (!plan) return { ok: false, code: "unknown_link", plan: null };
    if (plan.status === "cancelled") return { ok: false, code: "cancelled", plan };
    if (plan.status !== "pending") return { ok: false, code: "already_used", plan };
    if (account !== plan.wallet) return { ok: false, code: "wrong_wallet", plan };
    if (plan.riskAckRequired && !plan.riskAcked) return { ok: false, code: "risk_not_acknowledged", plan };
    if (plan.ordersBuilt >= MAX_ORDERS_PER_PLAN) return { ok: false, code: "too_many_quotes", plan };
    if (this.building.has(plan.id)) return { ok: false, code: "busy", plan };

    this.building.add(plan.id);
    plan.ordersBuilt++;
    try {
      let order: JupiterOrder;
      try {
        order = await this.fetchOrder(plan.input.mint, plan.output.mint, plan.amountRaw, plan.wallet);
      } catch (err) {
        return { ok: false, code: "refused", plan, refusal: this.quoteError(err) };
      }
      const problem = this.checkOrder(order, {
        inputMint: plan.input.mint,
        outputMint: plan.output.mint,
        amountRaw: plan.amountRaw,
        estimateUsd: plan.estimateUsd,
        inputSymbol: plan.input.symbol,
      });
      if (problem) return { ok: false, code: "refused", plan, refusal: problem };
      if (!order.transaction) return { ok: false, code: "refused", plan, refusal: { code: "quote_unavailable" } };

      // The transaction must be one this wallet signs. Anything else is not handed on.
      let parsed: ParsedTransaction;
      try {
        parsed = parseTransaction(Buffer.from(order.transaction, "base64"));
      } catch (err) {
        this.logger.warn("trade: Jupiter's transaction could not be read", { error: describe(err) });
        return { ok: false, code: "refused", plan, refusal: { code: "quote_unavailable" } };
      }
      if (!parsed.signers.includes(plan.wallet)) {
        this.logger.warn("trade: Jupiter's transaction is not signed by the taker");
        return { ok: false, code: "refused", plan, refusal: { code: "quote_unavailable" } };
      }
      // The plan may have been cancelled or used while Jupiter was answering.
      if (plan.status !== "pending") return { ok: false, code: plan.status === "cancelled" ? "cancelled" : "already_used", plan };

      const quote = quoteView(order, this.now());
      plan.liveOrder = { requestId: order.requestId, transaction: order.transaction, lastValidBlockHeight: order.lastValidBlockHeight, quote };
      const moved = quote.outAmountRaw * 10_000n < plan.quote.outAmountRaw * BigInt(10_000 - PRICE_MOVE_TOLERANCE_BPS);
      return { ok: true, plan, transaction: order.transaction, quote, moved };
    } finally {
      this.building.delete(plan.id);
    }
  }

  // ------------------------------------------------------------------- submit

  /**
   * Takes the transaction back from the wallet. It must carry a valid signature
   * of the wallet the plan belongs to. From the moment it is accepted the link
   * is used up: one approval link, one signed transaction.
   */
  async submit(token: string, signedBase64: string): Promise<SubmitOutcome> {
    const plan = this.byToken(token);
    if (!plan) return { ok: false, code: "unknown_link", plan: null };
    if (plan.status === "cancelled") return { ok: false, code: "cancelled", plan };
    if (plan.status !== "pending") return { ok: false, code: "already_used", plan };
    const live = plan.liveOrder;
    if (!live) return { ok: false, code: "no_order", plan };

    let parsed: ParsedTransaction;
    let original: ParsedTransaction;
    try {
      if (!/^[A-Za-z0-9+/]+=*$/.test(signedBase64)) throw new Error("not base64");
      const bytes = Buffer.from(signedBase64, "base64");
      if (bytes.length === 0 || bytes.length > MAX_SIGNED_TX_BYTES) throw new Error("unexpected size");
      parsed = parseTransaction(bytes);
      original = parseTransaction(Buffer.from(live.transaction, "base64"));
    } catch {
      return { ok: false, code: "bad_transaction", plan };
    }
    if (!isSignedBy(parsed, plan.wallet)) return { ok: false, code: "wrong_signer", plan };
    const walletModified = !sameBytes(parsed.message, original.message);

    // Used up from here. Set before the first await so a second submit cannot slip in.
    plan.status = "submitted";

    // An approval that came after the quote's blockhash ran out can never land: say so and let the page re-quote.
    if (live.lastValidBlockHeight !== null) {
      try {
        if ((await this.deps.rpc.getBlockHeight()) > live.lastValidBlockHeight) {
          plan.status = "pending";
          plan.liveOrder = null;
          return { ok: false, code: "expired", plan };
        }
      } catch (err) {
        this.logger.debug("trade: block height check skipped", { error: describe(err) });
      }
    }

    const result = await this.land(live, signedBase64, parsed, walletModified);
    plan.result = result;
    plan.status = result.status === "success" ? "done" : result.status === "failed" ? "failed" : "submitted";
    plan.liveOrder = null;
    this.logger.info("trade: finished", { status: result.status, via: result.via, code: result.code, walletModified });
    const listener = this.resultListener;
    if (listener) {
      void Promise.resolve()
        .then(() => listener(plan, result))
        .catch((err: unknown) => this.logger.error("trade: result listener failed", { error: describe(err).replace(/bot\d+:[\w-]+/g, "bot<redacted>") }));
    }
    return { ok: true, plan, result };
  }

  /**
   * Jupiter's /execute first. If Jupiter will not take the transaction (for
   * instance because the wallet added guard instructions before signing, which
   * changes the message Jupiter expects), the same signed transaction is sent
   * through our RPC node. That is safe to do after a failed /execute: a signed
   * transaction has one signature and can be processed at most once.
   */
  private async land(
    live: NonNullable<TradePlan["liveOrder"]>,
    signedBase64: string,
    parsed: ParsedTransaction,
    walletModified: boolean,
  ): Promise<TradeResult> {
    const ownSignature = transactionSignature(parsed);
    let executed: JupiterExecuteResult | null = null;
    let executeProblem: string | null = null;
    try {
      executed = await this.deps.jupiter.execute({ signedTransaction: signedBase64, requestId: live.requestId });
    } catch (err) {
      executeProblem = err instanceof JupiterError ? err.message : "could not reach Jupiter";
      this.logger.warn("trade: /execute did not answer", { error: describe(err) });
    }

    if (executed?.status === "Success") {
      return {
        status: "success",
        signature: executed.signature ?? ownSignature,
        via: "jupiter",
        inputRaw: executed.totalInputAmount,
        outputRaw: executed.totalOutputAmount,
        reason: null,
        code: executed.code,
        walletModified,
      };
    }

    const code = executed?.code ?? null;
    const failedOnChain = code !== null && code > 0;
    const cannotLand = code === -1004 || code === -1005 || (code !== null && code <= -2000);
    const failed = (reason: string, signature: string | null = executed?.signature ?? null): TradeResult => ({
      status: "failed",
      signature,
      via: "jupiter",
      inputRaw: null,
      outputRaw: null,
      reason,
      code,
      walletModified,
    });
    if (failedOnChain || cannotLand) return failed(executeFailureReason(code, executed?.error ?? null));
    // A swap filled by a market maker needs that maker's signature too, which only Jupiter can add.
    if (!isFullySigned(parsed)) return failed(executed ? executeFailureReason(code, executed.error) : `Jupiter could not be reached (${executeProblem}).`);

    this.logger.warn("trade: /execute refused the transaction, sending through RPC", { code, walletModified });
    const viaRpc = (status: TradeResult["status"], signature: string | null, reason: string | null): TradeResult => ({
      status,
      signature,
      via: "rpc",
      inputRaw: null,
      outputRaw: null,
      reason,
      code,
      walletModified,
    });
    let signature = ownSignature;
    try {
      signature = await this.deps.rpc.sendRawTransaction(signedBase64);
    } catch (err) {
      const message = err instanceof RpcError ? err.message : describe(err);
      // The node has seen this exact transaction: Jupiter did send it. Go and look at how it ended.
      if (!/already been processed/i.test(message) || !signature) {
        this.logger.warn("trade: RPC send failed", { error: message.slice(0, 200) });
        const why = /blockhash not found|block height exceeded/i.test(message)
          ? "The approval came too late and the quote had expired. Nothing was swapped."
          : /0x1771|slippage/i.test(message)
            ? "The price moved more than the slippage limit allowed, so the swap was not sent. Nothing was swapped."
            : /insufficient/i.test(message)
              ? "The wallet does not have enough funds for this swap. Nothing was swapped."
              : "The network refused the transaction. Nothing was swapped.";
        return viaRpc("failed", null, why);
      }
    }
    if (!signature) return viaRpc("unknown", null, "The transaction was sent, but I could not follow it.");
    const outcome = await this.deps.rpc.confirm(signature, { lastValidBlockHeight: live.lastValidBlockHeight });
    switch (outcome.status) {
      case "confirmed":
        return viaRpc("success", signature, null);
      case "failed":
        return viaRpc("failed", signature, "The swap reached the network and was rejected there (usually the price moved past the slippage limit). Nothing was swapped.");
      case "expired":
        return viaRpc("failed", null, "The swap did not land before its quote expired. Nothing was swapped.");
      case "unknown":
        return viaRpc("unknown", signature, "The swap was sent, but it had not confirmed when I stopped waiting.");
    }
  }

  // ------------------------------------------------------------------ helpers

  /** One Jupiter order for the wallet, re-asked with our own slippage limit if Jupiter's choice is above it. */
  private async fetchOrder(inputMint: string, outputMint: string, amountRaw: bigint, taker: string): Promise<JupiterOrder> {
    const order = await this.deps.jupiter.order({ inputMint, outputMint, amount: amountRaw, taker });
    if (order.slippageBps !== null && order.slippageBps > this.limits.maxSlippageBps) {
      return this.deps.jupiter.order({ inputMint, outputMint, amount: amountRaw, taker, slippageBps: this.limits.maxSlippageBps });
    }
    return order;
  }

  private quoteError(err: unknown): Refusal {
    if (err instanceof JupiterError && err.kind === "bad_request") return { code: "no_route", reason: err.message };
    this.logger.warn("trade: Jupiter quote failed", { error: describe(err) });
    return { code: "quote_unavailable" };
  }

  /** Every check a quote has to pass, at card time and again at tap time. Null means it passes. */
  private checkOrder(
    order: JupiterOrder,
    expected: { inputMint: string; outputMint: string; amountRaw: bigint; estimateUsd: number | null; inputSymbol: string },
  ): Refusal | null {
    if (order.inputMint !== expected.inputMint || order.outputMint !== expected.outputMint || order.inAmount !== expected.amountRaw) {
      this.logger.warn("trade: Jupiter answered for a different swap than was asked");
      return { code: "quote_unavailable" };
    }
    if (order.errorCode !== null || (order.transaction === null && order.errorMessage !== null)) {
      if (order.errorCode === 1) return { code: "insufficient_funds", symbol: expected.inputSymbol };
      if (order.errorCode === 2) return { code: "insufficient_sol" };
      return { code: "no_route", reason: order.errorMessage };
    }
    if (order.outAmount <= 0n) return { code: "no_route", reason: null };
    if (order.slippageBps !== null && order.slippageBps > this.limits.maxSlippageBps) {
      return { code: "slippage", bps: order.slippageBps, maxBps: this.limits.maxSlippageBps };
    }
    // No impact figure means the trade cannot be judged, so it does not go ahead.
    if (order.priceImpactPct === null || order.priceImpactPct > this.limits.maxPriceImpactPct) {
      return { code: "price_impact", pct: order.priceImpactPct, maxPct: this.limits.maxPriceImpactPct };
    }
    if (expected.estimateUsd === null && order.inUsdValue === null) return { code: "no_value" };
    if (order.inUsdValue !== null && order.inUsdValue > this.limits.maxTradeUsd * CAP_CROSSCHECK_FACTOR) {
      return { code: "over_cap", valueUsd: order.inUsdValue, capUsd: this.limits.maxTradeUsd };
    }
    if (expected.estimateUsd === null && order.inUsdValue !== null && order.inUsdValue > this.limits.maxTradeUsd) {
      return { code: "over_cap", valueUsd: order.inUsdValue, capUsd: this.limits.maxTradeUsd };
    }
    return null;
  }

  private forgetOldIds(): void {
    if (this.tokenById.size < 1_000) return;
    for (const [id, token] of this.tokenById) if (!this.plans.peek(token)) this.tokenById.delete(id);
  }
}

function clean(row: Partial<Record<string, number | null>> | undefined): Partial<Record<string, number>> {
  const out: Partial<Record<string, number>> = {};
  for (const [currency, value] of Object.entries(row ?? {})) {
    if (currency !== "last_updated_at" && typeof value === "number" && Number.isFinite(value) && value > 0) out[currency] = value;
  }
  return out;
}

function riskOf(assessment: Assessment): TradeRisk {
  const { report } = assessment;
  return {
    verdict: report.verdict,
    headline: report.headline,
    concerns: report.reasons
      .filter((r) => r.level === "critical" || r.level === "danger" || (report.verdict !== "red" && r.level === "caution"))
      .slice(0, MAX_CONCERNS)
      .map((r) => r.short),
  };
}

function quoteView(order: JupiterOrder, at: number): QuoteView {
  const fee = order.signatureFeeLamports !== null || order.prioritizationFeeLamports !== null ? (order.signatureFeeLamports ?? 0) + (order.prioritizationFeeLamports ?? 0) : null;
  return {
    inAmountRaw: order.inAmount,
    outAmountRaw: order.outAmount,
    minOutRaw: order.minOutAmount,
    slippageBps: order.slippageBps,
    priceImpactPct: order.priceImpactPct ?? 0,
    feeBps: order.feeBps,
    inUsdValue: order.inUsdValue,
    outUsdValue: order.outUsdValue,
    networkFeeLamports: fee,
    rentLamports: order.rentFeeLamports,
    gasless: order.gasless,
    at,
  };
}
