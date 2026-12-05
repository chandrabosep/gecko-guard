import { describe, expect, it } from "vitest";
import type { Candidate } from "../src/resolve/rank.js";
import { assessRisk } from "../src/risk/engine.js";
import type { Assessed, LookupResult } from "../src/service.js";
import { SOL_MINT, USDC_MINT } from "../src/solana/constants.js";
import { JupiterError, type JupiterExecuteResult, type JupiterOrder, type OrderParams } from "../src/solana/jupiter.js";
import { RpcError, type ConfirmOutcome, type TokenBalance } from "../src/solana/rpc.js";
import { conversionNote, orderFailureText, refusalText, resultText, submitFailureText, tradeRows, tradeTitle } from "../src/trade/describe.js";
import { counterAssetIn, isPronounToken, tradeRequestFromIntent } from "../src/trade/request.js";
import { executeFailureReason, MAX_ORDERS_PER_PLAN, SOL_SELL_RESERVE_LAMPORTS, TRADE_TTL_MS, TradeService, type Refusal } from "../src/trade/service.js";
import { DEFAULT_LIMITS, type TradePlan, type TradeRequest, type TradeResult } from "../src/trade/types.js";
import { MemoryWalletStore } from "../src/wallet/store.js";
import type { TokenFacts } from "../src/types.js";
import { parseIntentRegex } from "../src/llm/intentRegex.js";
import { healthyFacts } from "./helpers/facts.js";
import { fillerKey, order, signModified, signTransaction, testWallet, toBase64, unsignedTransaction, type TestWallet } from "./helpers/solana.js";

/**
 * The trade service with Jupiter, the RPC node and CoinGecko replaced by
 * scripted stand-ins. The wallet is a real Ed25519 keypair made for the test,
 * so the signature checks are the real ones.
 */

const CHAT = 7;
const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WIF_MINT = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const FAKE_MINT = "FakeBonk11111111111111111111111111111111111";
/** CoinGecko simple price as recorded live: rupees and dollars per SOL and per USDC. */
const PRICES = { solana: { usd: 55.82, inr: 5190.04, last_updated_at: 1796500414 }, "usd-coin": { usd: 0.999566, inr: 92.94, last_updated_at: 1796500414 } };
const BONK_PRICE = 0.0000017;

const RED: Partial<TokenFacts> = { liquidityUsd: 400, holderCount: 12, top10HolderPct: 97, mintAuthority: "yes", freezeAuthority: "yes", coingeckoListed: false };

function assessed(overrides: Partial<TokenFacts> = {}): Assessed {
  const facts = healthyFacts({ mint: BONK_MINT, name: "Bonk", symbol: "BONK", priceUsd: BONK_PRICE, ...overrides });
  return { facts, report: assessRisk(facts) };
}

function candidate(a: Assessed): Candidate {
  return { facts: a.facts, risk: a.report } as unknown as Candidate;
}

interface HarnessOptions {
  /** Tokens by the name the user types (lower case) or by mint. */
  tokens?: Record<string, Assessed | "not_found" | "throw">;
  /** Look-alikes ranked behind the first match of a name. */
  ranked?: Record<string, Assessed[]>;
  mode?: "signed" | "watch" | "none";
  lamports?: bigint;
  balances?: TokenBalance[];
  decimals?: Record<string, number>;
  /** Changes each Jupiter order before it is returned. Return an Error to make the call fail. */
  orderWith?: (params: OrderParams, call: number) => Partial<JupiterOrder> | Error;
  execute?: Array<JupiterExecuteResult | Error>;
  blockHeight?: number | Error;
  send?: string | Error;
  confirm?: ConfirmOutcome;
  now?: () => number;
  limits?: Partial<typeof DEFAULT_LIMITS>;
}

function harness(options: HarnessOptions = {}) {
  const wallet = testWallet();
  const wallets = new MemoryWalletStore();
  const tokens: Record<string, Assessed | "not_found" | "throw"> = { bonk: assessed(), [BONK_MINT]: assessed(), ...options.tokens };
  const calls = {
    lookups: [] as string[],
    orders: [] as OrderParams[],
    executes: [] as Array<{ signedTransaction: string; requestId: string }>,
    sends: [] as string[],
    confirms: [] as string[],
    prices: [] as Array<{ ids: string[]; vs: string[] }>,
  };
  const unsigned = toBase64(unsignedTransaction({ signers: [wallet.publicKey] }));
  const executeScript = [...(options.execute ?? [])];

  const guard = {
    lookup: async (query: string): Promise<LookupResult> => {
      calls.lookups.push(query);
      const hit = tokens[query.toLowerCase()] ?? tokens[query];
      if (hit === "throw") throw new Error("CoinGecko is down");
      if (!hit || hit === "not_found") return { kind: "not_found", query, otherChainCount: 0, notes: [] };
      const others = options.ranked?.[query.toLowerCase()] ?? [];
      return { kind: "assessed", assessed: hit, query, ranked: [hit, ...others].map(candidate), otherChainCount: 0, notes: [] };
    },
    assess: async (mint: string): Promise<Assessed> => {
      const hit = Object.values(tokens).find((t): t is Assessed => typeof t === "object" && t.facts.mint === mint) ?? Object.values(options.ranked ?? {}).flat().find((t) => t.facts.mint === mint);
      if (!hit) throw new Error("unknown mint");
      return hit;
    },
  };
  const client = {
    getSimplePrice: async (ids: string[], vs: string[]) => {
      calls.prices.push({ ids, vs });
      return PRICES;
    },
    getToken: async (mint: string) => ({ data: { id: mint, type: "token" as const, attributes: { decimals: options.decimals?.[mint] ?? 5 } } }),
  };
  const jupiter = {
    order: async (params: OrderParams): Promise<JupiterOrder> => {
      calls.orders.push(params);
      const change = options.orderWith?.(params, calls.orders.length) ?? {};
      if (change instanceof Error) throw change;
      return order({
        requestId: `req-${calls.orders.length}`,
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        inAmount: params.amount,
        slippageBps: params.slippageBps ?? 50,
        transaction: params.taker ? unsigned : null,
        ...change,
      });
    },
    execute: async (params: { signedTransaction: string; requestId: string }): Promise<JupiterExecuteResult> => {
      calls.executes.push(params);
      const next = executeScript.shift() ?? { status: "Success", signature: "JupSig", code: 0, error: null, totalInputAmount: 10_000_000n, totalOutputAmount: 32_000_000_000n };
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const rpc = {
    getBalance: async () => options.lamports ?? 2_000_000_000n,
    getTokenBalances: async () => options.balances ?? [],
    getBlockHeight: async () => {
      if (options.blockHeight instanceof Error) throw options.blockHeight;
      return options.blockHeight ?? 100;
    },
    sendRawTransaction: async (signed: string) => {
      calls.sends.push(signed);
      if (options.send instanceof Error) throw options.send;
      return options.send ?? "RpcSig";
    },
    confirm: async (signature: string) => {
      calls.confirms.push(signature);
      return options.confirm ?? ({ status: "confirmed" } as const);
    },
  };
  const results: Array<{ plan: TradePlan; result: TradeResult }> = [];
  const service = new TradeService({ guard, client: client as never, jupiter, rpc, wallets, ...(options.now ? { now: options.now } : {}), ...(options.limits ? { limits: options.limits } : {}) });
  service.onResult((plan, result) => void results.push({ plan, result }));

  const ready = (async () => {
    const mode = options.mode ?? "signed";
    if (mode !== "none") await wallets.set({ chatId: CHAT, address: wallet.address, mode, linkedAt: "2026-12-06T00:00:00.000Z" });
  })();

  const prepare = async (request: TradeRequest) => {
    await ready;
    return service.prepare(CHAT, request);
  };
  /** Prepares a trade and expects a card. */
  const card = async (request: TradeRequest): Promise<TradePlan> => {
    const outcome = await prepare(request);
    if (outcome.kind !== "card") throw new Error(`expected a card, got ${JSON.stringify(outcome, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    return outcome.plan;
  };
  const refusal = async (request: TradeRequest): Promise<Refusal> => {
    const outcome = await prepare(request);
    if (outcome.kind !== "refused") throw new Error(`expected a refusal, got ${outcome.kind}`);
    return outcome.refusal;
  };
  return { service, wallet, wallets, calls, results, prepare, card, refusal, unsigned };
}

const buy = (amount: number, unit: TradeRequest["unit"], token = "BONK", counter?: TradeRequest["counter"]): TradeRequest => ({ side: "buy", token, amount, unit, counter });
const sell = (amount: number, unit: TradeRequest["unit"], token = "BONK", counter?: TradeRequest["counter"]): TradeRequest => ({ side: "sell", token, amount, unit, counter });
const bonkBalance = (amountRaw: bigint): TokenBalance => ({ mint: BONK_MINT, amountRaw, decimals: 5, frozenRaw: 0n });
const signedBy = (unsigned: string, wallet: TestWallet) => toBase64(signTransaction(new Uint8Array(Buffer.from(unsigned, "base64")), wallet));

// --------------------------------------------------------------- conversion

describe("turning what was said into an exact amount (CoinGecko rates)", () => {
  it("buy 500 rupees of BONK: rupees become SOL at CoinGecko's SOL price in rupees, and the rate is stated", async () => {
    const h = harness();
    const plan = await h.card(buy(500, "INR"));
    expect(plan.input.mint).toBe(SOL_MINT);
    expect(plan.output.mint).toBe(BONK_MINT);
    // 500 / 5190.04 = 0.096338371… SOL
    expect(plan.amountRaw).toBe(96_338_371n);
    expect(plan.conversion).toEqual({ kind: "fiat_to_asset", fiat: "INR", amount: 500, asset: "SOL", assetPriceInFiat: 5190.04 });
    expect(conversionNote(plan)).toBe("₹500 at 1 SOL = ₹5,190.04 (CoinGecko rate)");
    // In dollars, through the same CoinGecko answer: 0.096338371 SOL x $55.82.
    expect(plan.estimateUsd).toBeCloseTo(5.3776, 3);
    expect(h.calls.prices).toEqual([{ ids: ["solana", "usd-coin"], vs: ["usd", "inr"] }]);
    // Jupiter is asked for exactly that amount, for this wallet.
    expect(h.calls.orders).toEqual([{ inputMint: SOL_MINT, outputMint: BONK_MINT, amount: 96_338_371n, taker: h.wallet.address }]);
  });

  it("buy $10 of WIF pays with SOL by default, and with USDC when asked", async () => {
    const h = harness({ tokens: { wif: assessed({ mint: WIF_MINT, name: "dogwifhat", symbol: "WIF", priceUsd: 0.41 }) }, decimals: { [WIF_MINT]: 6 } });
    const withSol = await h.card(buy(10, "USD", "WIF"));
    expect(withSol.input.symbol).toBe("SOL");
    expect(withSol.amountRaw).toBe(179_147_259n); // 10 / 55.82
    expect(withSol.estimateUsd).toBeCloseTo(10, 6);
    expect(conversionNote(withSol)).toBe("$10 at 1 SOL = $55.82 (CoinGecko rate)");

    const withUsdc = await h.card(buy(10, "USD", "WIF", "USDC"));
    expect(withUsdc.input.mint).toBe(USDC_MINT);
    expect(withUsdc.amountRaw).toBe(10_004_341n); // 10 / 0.999566
    expect(withUsdc.output.decimals).toBe(6);
  });

  it("an amount in SOL or USDC is taken as it is, and names what pays", async () => {
    const h = harness();
    const sol = await h.card(buy(0.05, "SOL"));
    expect(sol.amountRaw).toBe(50_000_000n);
    expect(sol.conversion).toEqual({ kind: "direct" });
    expect(conversionNote(sol)).toBeNull();
    expect(sol.estimateUsd).toBeCloseTo(2.791, 6);

    const usdc = await h.card(buy(2.5, "USDC"));
    expect(usdc.input.mint).toBe(USDC_MINT);
    expect(usdc.amountRaw).toBe(2_500_000n);
  });

  it("buy 1000000 BONK: tokens are priced in dollars, turned into SOL, and the card says the amount received is an estimate", async () => {
    const h = harness();
    const plan = await h.card(buy(1_000_000, "TOKEN"));
    // 1,000,000 x $0.0000017 = $1.70, / $55.82 per SOL = 0.030455034 SOL
    expect(plan.amountRaw).toBe(30_455_034n);
    expect(conversionNote(plan)).toContain("1M BONK at $0.0000017 each, with 1 SOL = $55.82 (CoinGecko rates)");
    expect(conversionNote(plan)).toContain("estimate");
  });

  it("sell half and sell all work on the raw balance, to the last unit", async () => {
    const balance = 834_694_675_459_207_007n; // odd on purpose
    const h = harness({ balances: [bonkBalance(balance)], limits: { maxTradeUsd: 1e15 }, orderWith: () => ({ inUsdValue: null }) });
    const half = await h.card(sell(50, "PERCENT"));
    expect(half.input.mint).toBe(BONK_MINT);
    expect(half.output.mint).toBe(SOL_MINT);
    expect(half.amountRaw).toBe(417_347_337_729_603_503n);
    expect(conversionNote(half)).toBe("half of the 8,346,946,754,592 BONK in your wallet");

    const all = await h.card(sell(100, "PERCENT"));
    expect(all.amountRaw).toBe(balance);
    expect(conversionNote(all)).toContain("all of the");

    const quarter = await h.card(sell(25, "PERCENT"));
    expect(quarter.amountRaw).toBe(208_673_668_864_801_751n);
  });

  it("sell a number of tokens uses the token's own decimals, read from the chain", async () => {
    const h = harness({ balances: [{ mint: BONK_MINT, amountRaw: 5_000_000_00n, decimals: 2, frozenRaw: 0n }] });
    const plan = await h.card(sell(1234.56, "TOKEN"));
    expect(plan.input.decimals).toBe(2);
    expect(plan.amountRaw).toBe(123_456n);
  });

  it("sell $5 of BONK and sell 500 rupees of BONK: money becomes tokens at CoinGecko's token price", async () => {
    const h = harness({ balances: [bonkBalance(10n ** 13n)] });
    const dollars = await h.card(sell(5, "USD"));
    // $5 / $0.0000017 = 2,941,176.47058 BONK (5 decimals)
    expect(dollars.amountRaw).toBe(294_117_647_058n);
    expect(dollars.estimateUsd).toBeCloseTo(5, 6);
    expect(conversionNote(dollars)).toBe("$5 of BONK at $0.0000017 each (CoinGecko rate)");

    const rupees = await h.card(sell(500, "INR"));
    // ₹500 -> SOL -> dollars with the same CoinGecko answer: 500 / 5190.04 x 55.82 = $5.3776…
    expect(rupees.estimateUsd).toBeCloseTo((500 / 5190.04) * 55.82, 6);
    expect(conversionNote(rupees)).toContain("₹500 (about $5.38) of BONK");
  });

  it("selling pays out SOL unless USDC was asked for", async () => {
    const h = harness({ balances: [bonkBalance(10n ** 12n)] });
    expect((await h.card(sell(50, "PERCENT"))).output.mint).toBe(SOL_MINT);
    expect((await h.card(sell(50, "PERCENT", "BONK", "USDC"))).output.mint).toBe(USDC_MINT);
  });

  it("of the tokens sharing a name, a sale uses the one the wallet actually holds", async () => {
    const lookalike = assessed({ mint: FAKE_MINT, name: "Bonk Inu", symbol: "BONK" });
    const h = harness({ ranked: { bonk: [lookalike] }, balances: [{ mint: FAKE_MINT, amountRaw: 900n, decimals: 0, frozenRaw: 0n }] });
    const plan = await h.card(sell(100, "PERCENT"));
    expect(plan.target.mint).toBe(FAKE_MINT);
    expect(plan.amountRaw).toBe(900n);
  });

  it("selling SOL keeps a reserve for fees and pays out USDC", async () => {
    const h = harness({ lamports: 500_000_000n });
    const plan = await h.card(sell(100, "PERCENT", "SOL"));
    expect(plan.input.mint).toBe(SOL_MINT);
    expect(plan.output.mint).toBe(USDC_MINT);
    expect(plan.amountRaw).toBe(500_000_000n - SOL_SELL_RESERVE_LAMPORTS);
    expect(plan.estimateUsd).toBeCloseTo(0.49 * 55.82, 6);
    expect(plan.risk).toBeNull();
    expect(h.calls.lookups).toEqual([]);
  });
});

// ------------------------------------------------------ limits and refusals

describe("limits and refusals: nothing is prepared, and the reason is plain", () => {
  it("a trade above the dollar limit is refused before Jupiter is even asked", async () => {
    const h = harness();
    expect(await h.refusal(buy(50.01, "USD"))).toMatchObject({ code: "over_cap", capUsd: 50 });
    expect(await h.refusal(buy(5000, "INR"))).toMatchObject({ code: "over_cap" }); // about $53.78
    expect(await h.refusal(buy(1, "SOL"))).toMatchObject({ code: "over_cap" }); // $55.82
    expect(h.calls.orders).toEqual([]);
    // Exactly at the limit is allowed.
    expect((await h.prepare(buy(50, "USD"))).kind).toBe("card");
  });

  it("the limit comes from configuration", async () => {
    const h = harness({ limits: { maxTradeUsd: 5 } });
    expect(await h.refusal(buy(10, "USD"))).toEqual({ code: "over_cap", valueUsd: expect.closeTo(10, 6), capUsd: 5 });
    expect((await h.prepare(buy(5, "USD"))).kind).toBe("card");
  });

  it("selling is capped too", async () => {
    const h = harness({ balances: [bonkBalance(10n ** 14n)] });
    expect(await h.refusal(sell(100, "PERCENT"))).toMatchObject({ code: "over_cap" }); // 1e9 BONK x $0.0000017 = $1,700
    expect(h.calls.orders).toEqual([]);
  });

  it("Jupiter's own valuation is a second check on the limit", async () => {
    const h = harness({ orderWith: () => ({ inUsdValue: 80 }) });
    expect(await h.refusal(buy(10, "USD"))).toEqual({ code: "over_cap", valueUsd: 80, capUsd: 50 });
  });

  it("a trade nobody can value is refused: it cannot be checked against the limit", async () => {
    const h = harness({ tokens: { bonk: assessed({ priceUsd: null }) }, balances: [bonkBalance(10n ** 9n)], orderWith: () => ({ inUsdValue: null }) });
    expect(await h.refusal(sell(50, "PERCENT"))).toEqual({ code: "no_value" });
    // With only Jupiter's valuation, the limit is applied to that.
    const onlyJupiter = harness({ tokens: { bonk: assessed({ priceUsd: null }) }, balances: [bonkBalance(10n ** 9n)], orderWith: () => ({ inUsdValue: 51 }) });
    expect(await onlyJupiter.refusal(sell(50, "PERCENT"))).toMatchObject({ code: "over_cap", valueUsd: 51 });
  });

  it("a quote that moves the price too far is refused, and so is one with no impact figure", async () => {
    expect(await harness({ orderWith: () => ({ priceImpactPct: 3.01 }) }).refusal(buy(5, "USD"))).toEqual({ code: "price_impact", pct: 3.01, maxPct: 3 });
    expect(await harness({ orderWith: () => ({ priceImpactPct: null }) }).refusal(buy(5, "USD"))).toEqual({ code: "price_impact", pct: null, maxPct: 3 });
    expect((await harness({ orderWith: () => ({ priceImpactPct: 3 }) }).prepare(buy(5, "USD"))).kind).toBe("card");
    expect((await harness({ limits: { maxPriceImpactPct: 10 }, orderWith: () => ({ priceImpactPct: 8 }) }).prepare(buy(5, "USD"))).kind).toBe("card");
  });

  it("when Jupiter picks more slippage than the limit, the order is asked for again at the limit", async () => {
    const h = harness({ orderWith: (params) => ({ slippageBps: params.slippageBps ?? 500 }) });
    const plan = await h.card(buy(5, "USD"));
    expect(h.calls.orders.map((o) => o.slippageBps)).toEqual([undefined, 300]);
    expect(plan.quote.slippageBps).toBe(300);
    // If the answer is still above the limit, the trade is refused.
    const stubborn = harness({ orderWith: () => ({ slippageBps: 500 }) });
    expect(await stubborn.refusal(buy(5, "USD"))).toEqual({ code: "slippage", bps: 500, maxBps: 300 });
  });

  it("a wallet that cannot pay is told so, from Jupiter's own check of the wallet", async () => {
    const noFunds = harness({ orderWith: () => ({ transaction: null, errorCode: 1, errorMessage: "Insufficient funds" }) });
    expect(await noFunds.refusal(buy(5, "USD"))).toEqual({ code: "insufficient_funds", symbol: "SOL" });
    const noGas = harness({ balances: [bonkBalance(10n ** 9n)], orderWith: () => ({ transaction: null, errorCode: 2, errorMessage: "Insufficient SOL for gas" }) });
    expect(await noGas.refusal(sell(50, "PERCENT"))).toEqual({ code: "insufficient_sol" });
  });

  it("selling more than the wallet holds, or a token it does not hold, is refused with the real balance", async () => {
    const h = harness({ balances: [bonkBalance(500_000n)] }); // 5 BONK
    expect(await h.refusal(sell(10, "TOKEN"))).toEqual({ code: "insufficient_balance", symbol: "BONK", have: "5", want: "10" });
    expect(await h.refusal(sell(5, "USD"))).toMatchObject({ code: "insufficient_balance" });
    expect(await harness().refusal(sell(50, "PERCENT"))).toEqual({ code: "no_balance", symbol: "BONK" });
    // Frozen tokens cannot be moved, so they are not offered for sale.
    expect(await harness({ balances: [{ mint: BONK_MINT, amountRaw: 0n, decimals: 5, frozenRaw: 9_000_000n }] }).refusal(sell(100, "PERCENT"))).toEqual({ code: "no_balance", symbol: "BONK" });
    expect(h.calls.orders).toEqual([]);
  });

  it("an order without an amount, with a nonsense amount, or for an unknown token is not guessed at", async () => {
    const h = harness({ balances: [bonkBalance(10n ** 9n)] });
    expect(await h.refusal({ side: "buy", token: "BONK", amount: null, unit: null })).toEqual({ code: "no_amount" });
    expect(await h.refusal(buy(-5, "USD"))).toEqual({ code: "no_amount" });
    expect(await h.refusal(buy(50, "PERCENT"))).toEqual({ code: "no_amount" });
    expect(await h.refusal(sell(150, "PERCENT"))).toEqual({ code: "no_amount" });
    expect(await h.refusal(buy(5, "USD", ""))).toEqual({ code: "no_token" });
    expect(await h.refusal(buy(5, "USD", "NOSUCHTOKEN"))).toEqual({ code: "token_not_found", query: "NOSUCHTOKEN" });
    expect(await h.refusal(buy(0.0000000001, "SOL"))).toEqual({ code: "amount_too_small" });
    expect(h.calls.orders).toEqual([]);
  });

  it("no risk check, no buy: if the token cannot be checked, nothing is prepared", async () => {
    const h = harness({ tokens: { bonk: "throw" } });
    expect(await h.refusal(buy(5, "USD"))).toEqual({ code: "lookup_failed" });
    expect(h.calls.orders).toEqual([]);
    expect(refusalText({ code: "lookup_failed" }, "buy", DEFAULT_LIMITS)).toContain("only prepared after the token has been checked");
  });

  it("Jupiter's refusals and outages are passed on honestly", async () => {
    const noRoute = harness({ orderWith: () => new JupiterError("Could not find any route", "bad_request", 400) });
    expect(await noRoute.refusal(buy(5, "USD"))).toEqual({ code: "no_route", reason: "Could not find any route" });
    const down = harness({ orderWith: () => new JupiterError("Jupiter did not answer in time", "timeout") });
    expect(await down.refusal(buy(5, "USD"))).toEqual({ code: "quote_unavailable" });
    // An answer for a different swap than was asked is never used.
    const wrong = harness({ orderWith: () => ({ outputMint: WIF_MINT }) });
    expect(await wrong.refusal(buy(5, "USD"))).toEqual({ code: "quote_unavailable" });
    const wrongAmount = harness({ orderWith: (params) => ({ inAmount: params.amount + 1n }) });
    expect(await wrongAmount.refusal(buy(5, "USD"))).toEqual({ code: "quote_unavailable" });
  });

  it("without a wallet that can trade there is no card", async () => {
    expect(await harness({ mode: "none" }).prepare(buy(5, "USD"))).toEqual({ kind: "needs_wallet", reason: "none" });
    const watch = harness({ mode: "watch" });
    expect(await watch.prepare(buy(5, "USD"))).toEqual({ kind: "needs_wallet", reason: "watch_only" });
    expect(watch.calls.orders).toEqual([]);
    expect(watch.calls.lookups).toEqual([]);
  });

  it("every refusal has plain words, and none of them claims anything was bought or sold", () => {
    const refusals: Refusal[] = [
      { code: "no_token" },
      { code: "no_amount" },
      { code: "token_not_found", query: "XYZ" },
      { code: "lookup_failed" },
      { code: "balance_unavailable" },
      { code: "same_asset" },
      { code: "token_details" },
      { code: "no_price", symbol: "XYZ" },
      { code: "no_value" },
      { code: "no_balance", symbol: "XYZ" },
      { code: "insufficient_balance", symbol: "XYZ", have: "5", want: "10" },
      { code: "amount_too_small" },
      { code: "over_cap", valueUsd: 80, capUsd: 50 },
      { code: "price_impact", pct: 12.5, maxPct: 3 },
      { code: "price_impact", pct: null, maxPct: 3 },
      { code: "slippage", bps: 500, maxBps: 300 },
      { code: "insufficient_funds", symbol: "SOL" },
      { code: "insufficient_sol" },
      { code: "no_route", reason: "Could not find any route." },
      { code: "quote_unavailable" },
    ];
    for (const side of ["buy", "sell"] as const) {
      for (const refusal of refusals) {
        const text = refusalText(refusal, side, DEFAULT_LIMITS);
        expect(text.length, refusal.code).toBeGreaterThan(20);
        expect(text, refusal.code).not.toMatch(/\b(was|been|have|has) (bought|sold|swapped|executed)\b(?<!Nothing was (bought|sold|swapped|executed))/);
        expect(text, refusal.code).not.toMatch(/undefined|NaN|\[object/);
      }
    }
    expect(refusalText({ code: "over_cap", valueUsd: 80, capUsd: 50 }, "buy", DEFAULT_LIMITS)).toBe(
      "That trade is worth about $80.00, which is above this bot's limit of $50.00 per trade. Nothing was prepared. Try a smaller amount.",
    );
    expect(refusalText({ code: "price_impact", pct: 12.5, maxPct: 3 }, "buy", DEFAULT_LIMITS)).toContain("12.5% against you, which is above the 3% limit");
  });
});

// ---------------------------------------------------------------- red gate

describe("high-risk tokens: an explicit 'I understand' before any approval link works", () => {
  it("a buy of a red token needs acknowledging; until then the sign page gets no transaction", async () => {
    const h = harness({ tokens: { scam: assessed({ mint: FAKE_MINT, name: "Scam Coin", symbol: "SCAM", ...RED }) } });
    const plan = await h.card(buy(5, "USD", "SCAM"));
    expect(plan.risk?.verdict).toBe("red");
    expect(plan.riskAckRequired).toBe(true);
    expect(plan.riskAcked).toBe(false);
    expect(plan.risk?.concerns.length).toBeGreaterThan(0);

    const ordersBefore = h.calls.orders.length;
    const blocked = await h.service.order(plan.token, h.wallet.address);
    expect(blocked).toMatchObject({ ok: false, code: "risk_not_acknowledged" });
    // Not even a quote was fetched for the wallet.
    expect(h.calls.orders).toHaveLength(ordersBefore);
    expect(orderFailureText("risk_not_acknowledged", plan, undefined, DEFAULT_LIMITS)).toContain("I understand the risk");

    // Only the chat the card belongs to can acknowledge.
    expect(h.service.acknowledgeRisk(999, plan.id)).toBeNull();
    expect(plan.riskAcked).toBe(false);
    expect(h.service.acknowledgeRisk(CHAT, plan.id)).toBe(plan);
    expect(plan.riskAcked).toBe(true);
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: true });
  });

  it("green and yellow tokens need no extra step, and neither does selling a red one", async () => {
    const yellow = assessed({ mint: WIF_MINT, name: "Mintable", symbol: "MINT", mintAuthority: "yes" });
    expect(yellow.report.verdict).toBe("yellow");
    const h = harness({
      tokens: { mint: yellow, scam: assessed({ mint: FAKE_MINT, name: "Scam Coin", symbol: "SCAM", ...RED }) },
      balances: [{ mint: FAKE_MINT, amountRaw: 1_000_000n, decimals: 5, frozenRaw: 0n }],
    });
    expect((await h.card(buy(5, "USD"))).riskAckRequired).toBe(false);
    const careful = await h.card(buy(5, "USD", "MINT"));
    expect(careful.risk?.verdict).toBe("yellow");
    expect(careful.riskAckRequired).toBe(false);
    // Getting out of a risky token is not gated.
    const exit = await h.card(sell(100, "PERCENT", "SCAM"));
    expect(exit.risk?.verdict).toBe("red");
    expect(exit.riskAckRequired).toBe(false);
  });
});

// ------------------------------------------------------------- the token

describe("approval links: one use, short life, one chat, one wallet", () => {
  it("the token is long and random, and the public id is useless outside its chat", async () => {
    const h = harness();
    const a = await h.card(buy(5, "USD"));
    const b = await h.card(buy(5, "USD"));
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.id).not.toBe(a.token);
    expect(h.service.byToken(a.token)).toBe(a);
    expect(h.service.byId(CHAT, a.id)).toBe(a);
    expect(h.service.byId(8, a.id)).toBeNull();
    expect(h.service.cancel(8, a.id)).toBeNull();
    expect(h.service.byToken("x".repeat(43))).toBeNull();
  });

  it("only the wallet the trade was prepared for is given a transaction", async () => {
    const h = harness();
    const plan = await h.card(buy(5, "USD"));
    const other = testWallet();
    const before = h.calls.orders.length;
    expect(await h.service.order(plan.token, other.address)).toMatchObject({ ok: false, code: "wrong_wallet" });
    expect(h.calls.orders).toHaveLength(before);
    const ok = await h.service.order(plan.token, h.wallet.address);
    expect(ok).toMatchObject({ ok: true, transaction: h.unsigned, moved: false });
    // The fresh order was built for the stored mints, amount and wallet, whatever the page might send.
    expect(h.calls.orders.at(-1)).toEqual({ inputMint: SOL_MINT, outputMint: BONK_MINT, amount: plan.amountRaw, taker: h.wallet.address });
  });

  it("expires after ten minutes", async () => {
    let now = 1_800_000_000_000;
    const h = harness({ now: () => now });
    const plan = await h.card(buy(5, "USD"));
    expect(plan.expiresAt).toBe(now + TRADE_TTL_MS);
    now += TRADE_TTL_MS - 1;
    expect(h.service.byToken(plan.token)).toBe(plan);
    now += 1;
    expect(h.service.byToken(plan.token)).toBeNull();
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: false, code: "unknown_link" });
    expect(await h.service.submit(plan.token, "AAAA")).toMatchObject({ ok: false, code: "unknown_link" });
    expect(h.service.byId(CHAT, plan.id)).toBeNull();
  });

  it("is used up by one signed transaction: no second order, no second submit", async () => {
    const h = harness();
    const plan = await h.card(buy(5, "USD"));
    await h.service.order(plan.token, h.wallet.address);
    const signed = signedBy(h.unsigned, h.wallet);
    expect(await h.service.submit(plan.token, signed)).toMatchObject({ ok: true, result: { status: "success" } });
    expect(plan.status).toBe("done");

    expect(await h.service.submit(plan.token, signed)).toMatchObject({ ok: false, code: "already_used" });
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: false, code: "already_used" });
    expect(h.service.cancel(CHAT, plan.id)).toBeNull();
    expect(h.calls.executes).toHaveLength(1);
  });

  it("two submits at the same moment send one transaction", async () => {
    const h = harness();
    const plan = await h.card(buy(5, "USD"));
    await h.service.order(plan.token, h.wallet.address);
    const signed = signedBy(h.unsigned, h.wallet);
    const outcomes = await Promise.all([h.service.submit(plan.token, signed), h.service.submit(plan.token, signed)]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.find((o) => !o.ok)).toMatchObject({ code: "already_used" });
    expect(h.calls.executes).toHaveLength(1);
  });

  it("a cancelled trade cannot be approved", async () => {
    const h = harness();
    const plan = await h.card(buy(5, "USD"));
    expect(h.service.cancel(CHAT, plan.id)).toBe(plan);
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: false, code: "cancelled" });
    expect(await h.service.submit(plan.token, "AAAA")).toMatchObject({ ok: false, code: "cancelled" });
    const fromPage = await h.card(buy(5, "USD"));
    expect(h.service.cancelByToken(fromPage.token)).toBe(fromPage);
    expect(fromPage.status).toBe("cancelled");
  });

  it("a link can ask for a fresh quote a limited number of times", async () => {
    const h = harness();
    const plan = await h.card(buy(5, "USD"));
    for (let i = 0; i < MAX_ORDERS_PER_PLAN; i++) expect((await h.service.order(plan.token, h.wallet.address)).ok).toBe(true);
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: false, code: "too_many_quotes" });
  });
});

// ------------------------------------------------------------ at tap time

describe("the fresh order at approval time", () => {
  it("is checked against the same limits as the card", async () => {
    const h = harness({ orderWith: (_p, call) => (call === 1 ? {} : { priceImpactPct: 9 }) });
    const plan = await h.card(buy(5, "USD"));
    const refused = await h.service.order(plan.token, h.wallet.address);
    expect(refused).toMatchObject({ ok: false, code: "refused", refusal: { code: "price_impact", pct: 9 } });
    expect(plan.liveOrder).toBeNull();
    expect(orderFailureText("refused", plan, { code: "price_impact", pct: 9, maxPct: 3 }, DEFAULT_LIMITS)).toContain("Nothing was sent.");
  });

  it("says when the price has moved against the user since the card was made", async () => {
    const h = harness({ orderWith: (_p, call) => (call === 1 ? { outAmount: 1_000_000n } : { outAmount: 979_999n }) });
    const plan = await h.card(buy(5, "USD"));
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: true, moved: true });
    // Within two percent, or better than the card: no fuss.
    const steady = harness({ orderWith: (_p, call) => (call === 1 ? { outAmount: 1_000_000n } : { outAmount: 980_000n }) });
    const steadyPlan = await steady.card(buy(5, "USD"));
    expect(await steady.service.order(steadyPlan.token, steady.wallet.address)).toMatchObject({ ok: true, moved: false });
  });

  it("a wallet that has run out of funds since the card is told so", async () => {
    const h = harness({ orderWith: (_p, call) => (call === 1 ? {} : { transaction: null, errorCode: 1, errorMessage: "Insufficient funds" }) });
    const plan = await h.card(buy(5, "USD"));
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: false, code: "refused", refusal: { code: "insufficient_funds", symbol: "SOL" } });
  });

  it("a transaction that the wallet is not a signer of is never handed to the page", async () => {
    const stranger = toBase64(unsignedTransaction({ signers: [fillerKey(4)] }));
    const h = harness({ orderWith: (_p, call) => (call === 1 ? {} : { transaction: stranger }) });
    const plan = await h.card(buy(5, "USD"));
    expect(await h.service.order(plan.token, h.wallet.address)).toMatchObject({ ok: false, code: "refused", refusal: { code: "quote_unavailable" } });
    const garbage = harness({ orderWith: (_p, call) => (call === 1 ? {} : { transaction: "AAAA" }) });
    const garbagePlan = await garbage.card(buy(5, "USD"));
    expect(await garbage.service.order(garbagePlan.token, garbage.wallet.address)).toMatchObject({ ok: false, code: "refused" });
  });
});

// ------------------------------------------------------------------ submit

describe("the signed transaction", () => {
  async function ordered(options: HarnessOptions = {}) {
    const h = harness(options);
    const plan = await h.card(buy(5, "USD"));
    const live = await h.service.order(plan.token, h.wallet.address);
    if (!live.ok) throw new Error("no order");
    return { ...h, plan };
  }

  it("must carry a valid signature of the wallet the trade belongs to", async () => {
    const h = await ordered();
    const thief = testWallet();
    // Signed with another key.
    expect(await h.service.submit(h.plan.token, signedBy(h.unsigned, thief))).toMatchObject({ ok: false, code: "wrong_signer" });
    // Not signed at all.
    expect(await h.service.submit(h.plan.token, h.unsigned)).toMatchObject({ ok: false, code: "wrong_signer" });
    // A different transaction, validly signed by someone else.
    const theirs = toBase64(signTransaction(unsignedTransaction({ signers: [thief.publicKey] }), thief));
    expect(await h.service.submit(h.plan.token, theirs)).toMatchObject({ ok: false, code: "wrong_signer" });
    // Signed, then altered.
    const signed = signTransaction(new Uint8Array(Buffer.from(h.unsigned, "base64")), h.wallet);
    expect(await h.service.submit(h.plan.token, toBase64(Uint8Array.from([...signed, 1])))).toMatchObject({ ok: false, code: "wrong_signer" });
    // Not a transaction.
    for (const junk of ["", "not base64 !!", "AAAA", toBase64(new Uint8Array(5000))]) expect(await h.service.submit(h.plan.token, junk)).toMatchObject({ ok: false, code: "bad_transaction" });

    expect(h.calls.executes).toEqual([]);
    expect(h.calls.sends).toEqual([]);
    expect(h.plan.status).toBe("pending");
    expect(submitFailureText("wrong_signer", h.plan)).toContain("Nothing was sent.");
  });

  it("cannot be submitted before a quote was fetched for it", async () => {
    const h = harness();
    const plan = await h.card(buy(5, "USD"));
    expect(await h.service.submit(plan.token, signedBy(h.unsigned, h.wallet))).toMatchObject({ ok: false, code: "no_order" });
    expect(h.calls.executes).toEqual([]);
  });

  it("goes to Jupiter with the order's request id, and the result is reported with Jupiter's own amounts", async () => {
    const h = await ordered();
    const signed = signedBy(h.unsigned, h.wallet);
    const outcome = await h.service.submit(h.plan.token, signed);
    expect(h.calls.executes).toEqual([{ signedTransaction: signed, requestId: "req-2" }]);
    expect(outcome).toMatchObject({
      ok: true,
      result: { status: "success", signature: "JupSig", via: "jupiter", inputRaw: 10_000_000n, outputRaw: 32_000_000_000n, walletModified: false },
    });
    expect(h.calls.sends).toEqual([]);
    await Promise.resolve();
    expect(h.results).toHaveLength(1);
    expect(h.results[0]?.plan).toBe(h.plan);
    const text = resultText(h.plan, h.results[0]!.result);
    expect(text.headline).toBe("Buy BONK: done");
    expect(text.lines[0]).toBe("You paid 0.01 SOL and received 320,000 BONK.");
  });

  it("an approval that came after the quote ran out is not sent, and a fresh quote can be taken on the same link", async () => {
    const h = await ordered({ blockHeight: 455_912_120 }); // one past the order's lastValidBlockHeight
    const signed = signedBy(h.unsigned, h.wallet);
    expect(await h.service.submit(h.plan.token, signed)).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.executes).toEqual([]);
    expect(h.plan.status).toBe("pending");
    expect(h.plan.liveOrder).toBeNull();
    expect(submitFailureText("expired", h.plan)).toContain("Get a fresh quote");
    // The stale signature is no use without a new order.
    expect(await h.service.submit(h.plan.token, signed)).toMatchObject({ ok: false, code: "no_order" });
    expect((await h.service.order(h.plan.token, h.wallet.address)).ok).toBe(true);
  });

  it("if the block height cannot be read, the transaction is still sent", async () => {
    const h = await ordered({ blockHeight: new RpcError("getBlockHeight: timed out", "timeout") });
    expect(await h.service.submit(h.plan.token, signedBy(h.unsigned, h.wallet))).toMatchObject({ ok: true, result: { status: "success" } });
  });
});

// ----------------------------------------------------------- the fallback

describe("when Jupiter's /execute will not take the transaction", () => {
  async function submitted(options: HarnessOptions, sign: (unsigned: Uint8Array, wallet: TestWallet) => Uint8Array = signTransaction) {
    const h = harness(options);
    const plan = await h.card(buy(5, "USD"));
    await h.service.order(plan.token, h.wallet.address);
    const signed = toBase64(sign(new Uint8Array(Buffer.from(h.unsigned, "base64")), h.wallet));
    const outcome = await h.service.submit(plan.token, signed);
    if (!outcome.ok) throw new Error(`submit failed: ${outcome.code}`);
    return { ...h, plan, signed, result: outcome.result };
  }
  const rejected = (code: number, error: string, signature: string | null = null): JupiterExecuteResult => ({ status: "Failed", signature, code, error, totalInputAmount: null, totalOutputAmount: null });

  it("a wallet-modified transaction that /execute rejects is sent through the RPC node and confirmed", async () => {
    // Phantom may add its own guard instructions before signing; Jupiter then answers -3, "invalid message bytes".
    const h = await submitted({ execute: [rejected(-3, "Invalid message bytes")], send: "RpcSig", confirm: { status: "confirmed" } }, signModified);
    expect(h.calls.executes).toHaveLength(1);
    // The very same signed bytes, nothing rebuilt and nothing re-signed.
    expect(h.calls.sends).toEqual([h.signed]);
    expect(h.calls.confirms).toEqual(["RpcSig"]);
    expect(h.result).toMatchObject({ status: "success", via: "rpc", signature: "RpcSig", walletModified: true, code: -3, inputRaw: null, outputRaw: null });
    expect(h.plan.status).toBe("done");
    // No amounts are claimed when Jupiter did not report them.
    const text = resultText(h.plan, h.result);
    expect(text.lines.join(" ")).toContain("is confirmed");
    expect(text.lines.join(" ")).toContain("sent through the Solana network directly");
    expect(text.lines.join(" ")).not.toMatch(/received \d/);
  });

  it("falls back when /execute cannot be reached at all, or has lost the quote", async () => {
    const unreachable = await submitted({ execute: [new JupiterError("could not reach Jupiter", "network")] });
    expect(unreachable.calls.sends).toHaveLength(1);
    expect(unreachable.result).toMatchObject({ status: "success", via: "rpc" });
    const lost = await submitted({ execute: [rejected(-1, "Missing cached order")] });
    expect(lost.result).toMatchObject({ status: "success", via: "rpc" });
  });

  it("does NOT fall back when the swap reached the chain and failed there: that is the final answer", async () => {
    const h = await submitted({ execute: [rejected(6001, "Slippage tolerance exceeded", "OnChainSig")] });
    expect(h.calls.sends).toEqual([]);
    expect(h.result).toMatchObject({ status: "failed", via: "jupiter", signature: "OnChainSig", code: 6001 });
    expect(h.result.reason).toContain("slippage limit");
    expect(h.plan.status).toBe("failed");
    expect(resultText(h.plan, h.result).headline).toBe("Buy BONK: not completed");
  });

  it("does not fall back for a quote that has expired, or for a swap only Jupiter can complete", async () => {
    const expired = await submitted({ execute: [rejected(-1005, "Transaction expired")] });
    expect(expired.calls.sends).toEqual([]);
    expect(expired.result).toMatchObject({ status: "failed" });
    expect(expired.result.reason).toContain("too late");
    const rfq = await submitted({ execute: [rejected(-2004, "Swap rejected")] });
    expect(rfq.calls.sends).toEqual([]);
  });

  it("a swap that needs a market maker's signature as well cannot go through an ordinary node", async () => {
    const wallet = testWallet();
    const twoSigner = unsignedTransaction({ signers: [fillerKey(5), wallet.publicKey] });
    const wallets = new MemoryWalletStore();
    await wallets.set({ chatId: CHAT, address: wallet.address, mode: "signed", linkedAt: "x" });
    const sends: string[] = [];
    const service = new TradeService({
      guard: { lookup: async (query: string) => ({ kind: "assessed", assessed: assessed(), query, ranked: [], otherChainCount: 0, notes: [] }), assess: async () => assessed() },
      client: { getSimplePrice: async () => PRICES, getToken: async () => ({ data: { id: "x", type: "token", attributes: { decimals: 5 } } }) } as never,
      jupiter: {
        order: async (params: OrderParams) => order({ inputMint: params.inputMint, outputMint: params.outputMint, inAmount: params.amount, transaction: toBase64(twoSigner) }),
        execute: async () => rejected(-2, "Invalid signed transaction"),
      },
      rpc: { getBalance: async () => 1n, getTokenBalances: async () => [], getBlockHeight: async () => 1, sendRawTransaction: async (s: string) => (sends.push(s), "x"), confirm: async () => ({ status: "confirmed" as const }) },
      wallets,
    });
    const prepared = await service.prepare(CHAT, buy(5, "USD"));
    if (prepared.kind !== "card") throw new Error("no card");
    await service.order(prepared.plan.token, wallet.address);
    const outcome = await service.submit(prepared.plan.token, toBase64(signTransaction(twoSigner, wallet, 1)));
    expect(outcome).toMatchObject({ ok: true, result: { status: "failed", via: "jupiter" } });
    expect(sends).toEqual([]);
  });

  it("reports honestly when the fallback itself fails, expires, or cannot be followed", async () => {
    const refused = await submitted({ execute: [rejected(-3, "Invalid message bytes")], send: new RpcError("sendTransaction: Transaction simulation failed: Blockhash not found", "rpc", -32002) });
    expect(refused.result).toMatchObject({ status: "failed", via: "rpc", signature: null });
    expect(refused.result.reason).toContain("too late");

    const slipped = await submitted({ execute: [rejected(-3, "x")], send: new RpcError("sendTransaction: custom program error: 0x1771", "rpc") });
    expect(slipped.result.reason).toContain("slippage limit");

    const onChain = await submitted({ execute: [rejected(-3, "x")], confirm: { status: "failed", err: { InstructionError: [3, { Custom: 6001 }] } } });
    expect(onChain.result).toMatchObject({ status: "failed", via: "rpc", signature: "RpcSig" });

    const ranOut = await submitted({ execute: [rejected(-3, "x")], confirm: { status: "expired" } });
    expect(ranOut.result).toMatchObject({ status: "failed", signature: null });

    const unknown = await submitted({ execute: [rejected(-1000, "Failed to land")], confirm: { status: "unknown" } });
    expect(unknown.result).toMatchObject({ status: "unknown", via: "rpc", signature: "RpcSig" });
    expect(unknown.plan.status).toBe("submitted");
    const text = resultText(unknown.plan, unknown.result);
    expect(text.headline).toBe("Buy BONK: sent, not confirmed yet");
    expect(text.lines.join(" ")).toContain("so you don't trade twice");
  });

  it("if the node says it has already seen the transaction, the outcome is looked up instead of guessed", async () => {
    const h = await submitted({ execute: [new JupiterError("Jupiter error: internal", "server", 500)], send: new RpcError("sendTransaction: This transaction has already been processed", "rpc") });
    expect(h.calls.confirms).toHaveLength(1);
    expect(h.calls.confirms[0]).toMatch(/^[1-9A-HJ-NP-Za-km-z]{60,90}$/);
    expect(h.result).toMatchObject({ status: "success", via: "rpc" });
  });

  it("explains Jupiter's result codes in plain words", () => {
    expect(executeFailureReason(6001, "x")).toContain("slippage limit");
    expect(executeFailureReason(-1, null)).toContain("too late");
    expect(executeFailureReason(-3, null)).toContain("did not accept");
    expect(executeFailureReason(-1005, null)).toContain("expired");
    expect(executeFailureReason(-2004, null)).toContain("market maker");
    expect(executeFailureReason(42, null)).toContain("program error 42");
    expect(executeFailureReason(null, null)).toBe("Jupiter could not complete the swap.");
    for (const code of [6001, -1, -3, -1000, -1004, -2000, -2003, 7, null]) expect(executeFailureReason(code, null)).not.toMatch(/undefined|null/);
  });
});

// ------------------------------------------------------------ descriptions

describe("the trade in words (shared by the Telegram card and the sign page)", () => {
  it("lists what is paid, what is expected, the floor, the value, impact and fees, all from the quote", async () => {
    const h = harness();
    const plan = await h.card(buy(500, "INR"));
    expect(tradeTitle(plan)).toBe("Buy BONK");
    const rows = tradeRows(plan);
    expect(rows.map((r) => r.label)).toEqual(["You pay", "You receive (estimate)", "At the very least", "Value", "Price impact", "Jupiter fee", "Network fee"]);
    expect(rows[0]).toEqual({ label: "You pay", value: "0.09633 SOL", note: "₹500 at 1 SOL = ₹5,190.04 (CoinGecko rate)" });
    expect(rows[1]?.value).toBe("328,976 BONK");
    expect(rows[2]).toEqual({ label: "At the very least", value: "327,331 BONK", note: "If the price slips more than 0.5% the swap cancels itself" });
    expect(rows[3]).toEqual({ label: "Value", value: "about $0.56", note: "Jupiter's valuation" });
    expect(rows[4]?.value).toBe("0.57%");
    expect(rows[5]?.value).toBe("0.1%");
    expect(rows[6]?.value).toBe("about 0.00003805 SOL");
  });

  it("mentions the one-off deposit for a token the wallet has not held, and when Jupiter pays the fee", async () => {
    const rent = harness({ orderWith: () => ({ rentFeeLamports: 1_488_440 }) });
    expect(tradeRows(await rent.card(buy(5, "USD"))).at(-1)?.note).toContain("one-off 0.001488 SOL deposit");
    const gasless = harness({ orderWith: () => ({ gasless: true }) });
    expect(tradeRows(await gasless.card(buy(5, "USD"))).at(-1)).toEqual({ label: "Network fee", value: "paid by Jupiter for this swap" });
  });
});

// ---------------------------------------------------------------- requests

describe("reading an order from a message", () => {
  const request = (text: string) => tradeRequestFromIntent(parseIntentRegex(text), text);

  it("reads the orders in the brief", () => {
    expect(request("buy 500 rupees of BONK")).toEqual({ side: "buy", token: "BONK", amount: 500, unit: "INR", counter: undefined });
    expect(request("buy $10 of WIF")).toEqual({ side: "buy", token: "WIF", amount: 10, unit: "USD", counter: undefined });
    expect(request("sell half my WIF")).toEqual({ side: "sell", token: "WIF", amount: 50, unit: "PERCENT", counter: undefined });
    expect(request("sell all my PEPE")).toEqual({ side: "sell", token: "PEPE", amount: 100, unit: "PERCENT", counter: undefined });
  });

  it("reads other currencies, what to pay with, and what to be paid in", () => {
    expect(request("buy ₹250 of bonk")).toMatchObject({ amount: 250, unit: "INR", token: "bonk" });
    expect(request("buy rs 250 worth of bonk")).toMatchObject({ amount: 250, unit: "INR", token: "bonk" });
    expect(request("buy 5 euros of jup")).toMatchObject({ amount: 5, unit: "EUR", token: "jup" });
    expect(request("buy £3 of jup")).toMatchObject({ amount: 3, unit: "GBP", token: "jup" });
    expect(request("buy 0.05 sol of bonk")).toMatchObject({ amount: 0.05, unit: "SOL", token: "bonk" });
    expect(request("buy $10 of WIF with USDC")).toMatchObject({ amount: 10, unit: "USD", token: "WIF", counter: "USDC" });
    expect(request("buy bonk with 10 usdc")).toMatchObject({ amount: 10, unit: "USDC", token: "bonk" });
    expect(request("sell half my WIF for USDC")).toMatchObject({ side: "sell", amount: 50, unit: "PERCENT", token: "WIF", counter: "USDC" });
    expect(request("sell 25% of my bonk")).toMatchObject({ amount: 25, unit: "PERCENT", token: "bonk" });
    expect(request("buy 1000 bonk")).toMatchObject({ amount: 1000, unit: "TOKEN", token: "bonk" });
    expect(counterAssetIn("buy bonk using sol", "buy")).toBe("SOL");
    expect(counterAssetIn("buy bonk", "buy")).toBeUndefined();
  });

  it("never invents an amount or a token, and only reads orders", () => {
    expect(request("buy bonk")).toEqual({ side: "buy", token: "bonk", amount: null, unit: null, counter: undefined });
    expect(request("sell")).toMatchObject({ side: "sell", token: "", amount: null });
    expect(request("should i buy bonk?")).toBeNull();
    expect(request("is bonk safe")).toBeNull();
    expect(isPronounToken("it")).toBe(true);
    expect(isPronounToken(undefined)).toBe(true);
    expect(isPronounToken("BONK")).toBe(false);
  });
});
