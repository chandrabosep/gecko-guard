import { describe, expect, it } from "vitest";
import { portfolioMessage } from "../src/bot/walletMessages.js";
import { CoinGeckoClient, CoinGeckoError } from "../src/coingecko/client.js";
import { assessRisk } from "../src/risk/engine.js";
import type { Assessed } from "../src/service.js";
import { SOL_MINT } from "../src/solana/constants.js";
import type { TokenBalance } from "../src/solana/rpc.js";
import { MAX_RISK_BADGES, PortfolioService } from "../src/wallet/portfolio.js";
import { healthyFacts } from "./helpers/facts.js";
import { RECORDED_SIMPLE_PRICE, RECORDED_WALLET } from "./helpers/solana.js";
import { RED_FACTS } from "./helpers/trading.js";

/** The portfolio against CoinGecko's wallet response as recorded live, and against the RPC fallback. */

const ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

interface Options {
  walletBalances?: unknown | Error;
  balances?: TokenBalance[];
  lamports?: bigint;
  multi?: Array<{ mint: string; name: string; symbol: string; price: string | null }> | Error;
  verdictFor?: (mint: string) => Assessed | Error | Promise<Assessed>;
  maxBadges?: number;
  badgeBudgetMs?: number;
}

function service(options: Options = {}) {
  const calls = { wallet: 0, multi: [] as string[][], assessed: [] as string[], rpc: 0 };
  const green = (mint: string): Assessed => {
    const facts = healthyFacts({ mint });
    return { facts, report: assessRisk(facts) };
  };
  const portfolio = new PortfolioService({
    client: {
      getWalletBalances: async () => {
        calls.wallet++;
        if (options.walletBalances instanceof Error) throw options.walletBalances;
        return (options.walletBalances === undefined ? RECORDED_WALLET : options.walletBalances) as never;
      },
      getTokensMulti: async (mints: string[]) => {
        calls.multi.push(mints);
        if (options.multi instanceof Error) throw options.multi;
        return { data: (options.multi ?? []).map((t) => ({ id: t.mint, type: "token" as const, attributes: { address: t.mint, name: t.name, symbol: t.symbol, price_usd: t.price } })), included: [] };
      },
      getSimplePrice: async () => RECORDED_SIMPLE_PRICE,
    },
    rpc: {
      getBalance: async () => {
        calls.rpc++;
        return options.lamports ?? 1_500_000_000n;
      },
      getTokenBalances: async () => options.balances ?? [],
    },
    assess: async (mint) => {
      calls.assessed.push(mint);
      const out = await (options.verdictFor ?? green)(mint);
      if (out instanceof Error) throw out;
      return out;
    },
    ...(options.maxBadges !== undefined ? { maxBadges: options.maxBadges } : {}),
    ...(options.badgeBudgetMs !== undefined ? { badgeBudgetMs: options.badgeBudgetMs } : {}),
  });
  return { portfolio, calls };
}

describe("portfolio from CoinGecko's wallet endpoint (Analyst plan)", () => {
  it("takes holdings, prices, values and the total straight from the response", async () => {
    const { portfolio, calls } = service();
    const result = await portfolio.get(ADDRESS, { badges: false });
    expect(result.source).toBe("coingecko_wallet");
    expect(calls.rpc).toBe(0);
    const recorded = (RECORDED_WALLET as { data: { attributes: { total_value_usd: string; total_holdings: number; balances: Array<Record<string, string>> } } }).data.attributes;
    expect(result.totalUsd).toBe(Number(recorded.total_value_usd));
    expect(result.totalHoldings).toBe(recorded.total_holdings);
    expect(result.holdings).toHaveLength(recorded.balances.length);

    // Native SOL is listed under the System Program address; it becomes the wrapped-SOL mint so it can be traded.
    const sol = result.holdings[0]!;
    expect(sol).toMatchObject({ native: true, mint: SOL_MINT, symbol: "SOL", name: "Solana", verdict: null });
    expect(sol.amount).toBe(Number(recorded.balances[0]!["balance"]));
    expect(sol.valueUsd).toBe(Number(recorded.balances[0]!["value_usd"]));
    expect(sol.priceUsd).toBe(Number(recorded.balances[0]!["price_usd"]));
    // Largest first.
    const values = result.holdings.map((h) => h.valueUsd ?? -1);
    expect([...values].sort((a, b) => b - a)).toEqual(values);
    expect(result.notes[0]).toContain(`holds ${recorded.total_holdings} different tokens`);
  });

  it("asks the real client for /onchain/wallets/{address}/balances on the Pro plan, and not at all on Demo", async () => {
    const requests: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      requests.push(String(url));
      return new Response(JSON.stringify(RECORDED_WALLET), { status: 200 });
    }) as typeof fetch;
    const pro = new CoinGeckoClient({ plan: "pro", apiKey: "CG-test", fetchImpl });
    expect(await pro.getWalletBalances(ADDRESS)).toEqual(RECORDED_WALLET);
    expect(requests).toEqual([`https://pro-api.coingecko.com/api/v3/onchain/wallets/${ADDRESS}/balances?networks=solana`]);
    expect(requests[0]).not.toContain("CG-test");

    const demo = new CoinGeckoClient({ plan: "demo", apiKey: "CG-test", fetchImpl });
    expect(await demo.getWalletBalances(ADDRESS)).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("simple price asks for the coins and currencies in one cached call", async () => {
    const requests: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      requests.push(String(url));
      return new Response(JSON.stringify(RECORDED_SIMPLE_PRICE), { status: 200 });
    }) as typeof fetch;
    const client = new CoinGeckoClient({ plan: "pro", apiKey: "CG-test", fetchImpl });
    const price = await client.getSimplePrice(["solana", "usd-coin"], ["usd", "EUR"]);
    await client.getSimplePrice(["usd-coin", "solana"], ["eur", "usd"]);
    expect(requests).toEqual(["https://pro-api.coingecko.com/api/v3/simple/price?ids=solana%2Cusd-coin&include_last_updated_at=true&vs_currencies=eur%2Cusd"]);
    expect(price["solana"]?.["eur"]).toBe(RECORDED_SIMPLE_PRICE["solana"]?.["eur"]);
  });

  it("a token without a value is listed last, counted, and left out of nothing it should not be", async () => {
    const body = {
      data: {
        attributes: {
          total_value_usd: "12.5",
          total_holdings: 3,
          balances: [
            { network: "solana", address: "Unpriced1111111111111111111111111111111111", token_type: "spl", name: "Lookalike", symbol: "BONK", balance: "1000000", price_usd: null, value_usd: null },
            { network: "solana", address: BONK, token_type: "spl", name: "Bonk", symbol: "BONK", balance: "5000000", price_usd: "0.0000017", value_usd: "8.5" },
            { network: "solana", address: "11111111111111111111111111111111", token_type: "native", name: "Solana", symbol: "SOL", balance: "0.07", price_usd: "57", value_usd: "4" },
            { network: "solana", address: "Zero11111111111111111111111111111111111111", token_type: "spl", name: "Gone", symbol: "GONE", balance: "0", price_usd: "1", value_usd: "0" },
            { network: "eth", address: "0xabc", token_type: "erc20", name: "Other chain", symbol: "X", balance: "1", price_usd: "1", value_usd: "1" },
          ],
        },
      },
    };
    const { portfolio } = service({ walletBalances: body });
    const result = await portfolio.get(ADDRESS, { badges: false });
    expect(result.holdings.map((h) => h.name)).toEqual(["Bonk", "Solana", "Lookalike"]);
    expect(result.unvalued).toBe(1);
    expect(result.totalUsd).toBe(12.5);
    const text = portfolioMessage(result, "signed").text;
    expect(text).toContain("1 token has no price in CoinGecko's data and is left out of the total.");
    expect(text).toContain("3. <b>BONK</b> (Lookalike) · 1M · no price");
  });
});

describe("risk badges", () => {
  it("checks only the biggest tokens, never SOL, and stops at the cap", async () => {
    const { portfolio, calls } = service();
    const result = await portfolio.get(ADDRESS);
    const tokens = result.holdings.filter((h) => !h.native);
    expect(calls.assessed).toEqual(tokens.slice(0, MAX_RISK_BADGES).map((h) => h.mint));
    expect(calls.assessed).not.toContain(SOL_MINT);
    expect(result.badgesChecked).toBe(MAX_RISK_BADGES);
    expect(tokens.slice(0, MAX_RISK_BADGES).every((h) => h.verdict === "green")).toBe(true);
    expect(tokens.slice(MAX_RISK_BADGES).every((h) => h.verdict === null)).toBe(true);
    expect(result.holdings[0]?.verdict).toBeNull();
  });

  it("reuses a badge instead of looking the token up again", async () => {
    const { portfolio, calls } = service({ maxBadges: 2 });
    await portfolio.get(ADDRESS);
    await portfolio.get(ADDRESS);
    expect(calls.assessed).toHaveLength(2);
  });

  it("a lookup that fails or is too slow leaves that row without a badge; the portfolio still arrives", async () => {
    const { portfolio } = service({
      maxBadges: 3,
      badgeBudgetMs: 30,
      verdictFor: (mint) => {
        if (mint.startsWith("USD1")) return new CoinGeckoError("rate limited", "rate_limit");
        if (mint.startsWith("BNso")) return new Promise<Assessed>(() => undefined);
        const facts = healthyFacts({ mint, ...RED_FACTS });
        return { facts, report: assessRisk(facts) };
      },
    });
    const result = await portfolio.get(ADDRESS);
    const tokens = result.holdings.filter((h) => !h.native);
    expect(tokens.slice(0, 3).map((h) => h.verdict)).toEqual([null, null, "red"]);
    expect(result.badgesChecked).toBe(1);
    const message = portfolioMessage(result, "signed");
    expect(message.text).toContain("🔴 <b>");
    expect(message.text).toContain("Gecko Guard's quick risk rating, for your biggest token.");
    // A risky holding gets a button to its full check.
    expect(message.keyboard?.inline_keyboard.flat().map((b) => b.text)).toEqual([expect.stringMatching(/^Check /)]);
  });

  it("tokens worth pennies are not worth a lookup", async () => {
    const body = { data: { attributes: { total_value_usd: "0.5", total_holdings: 1, balances: [{ network: "solana", address: BONK, token_type: "spl", name: "Bonk", symbol: "BONK", balance: "100", price_usd: "0.005", value_usd: "0.5" }] } } };
    const { portfolio, calls } = service({ walletBalances: body });
    expect((await portfolio.get(ADDRESS)).badgesChecked).toBe(0);
    expect(calls.assessed).toEqual([]);
  });
});

describe("portfolio from the Solana network (Demo plan, or CoinGecko's wallet data unavailable)", () => {
  const balances: TokenBalance[] = [
    { mint: BONK, amountRaw: 500_000_000_000n, decimals: 5, frozenRaw: 0n },
    { mint: "Unknown111111111111111111111111111111111111", amountRaw: 42n, decimals: 0, frozenRaw: 0n },
  ];
  const multi = [{ mint: BONK, name: "Bonk", symbol: "BONK", price: "0.0000017" }];

  it("reads balances from the RPC node and prices them with CoinGecko", async () => {
    const { portfolio, calls } = service({ walletBalances: null, balances, multi });
    const result = await portfolio.get(ADDRESS, { badges: false });
    expect(result.source).toBe("rpc");
    expect(calls.multi).toEqual([[BONK, "Unknown111111111111111111111111111111111111"]]);
    const solUsd = RECORDED_SIMPLE_PRICE["solana"]!["usd"]!;
    expect(result.holdings.map((h) => [h.symbol, h.amount, h.valueUsd])).toEqual([
      ["SOL", 1.5, 1.5 * solUsd],
      ["BONK", 5_000_000, 5_000_000 * 0.0000017],
      [null, 42, null],
    ]);
    expect(result.totalUsd).toBeCloseTo(1.5 * solUsd + 8.5, 9);
    expect(result.unvalued).toBe(1);
    expect(result.totalHoldings).toBe(3);
  });

  it("falls back, and says so, when CoinGecko's wallet call fails", async () => {
    const { portfolio } = service({ walletBalances: new CoinGeckoError("server error", "server", 500), balances, multi });
    const result = await portfolio.get(ADDRESS, { badges: false });
    expect(result.source).toBe("rpc");
    expect(result.notes[0]).toContain("balances were read from the Solana network instead");
  });

  it("with no prices at all, holdings are listed without values and there is no total", async () => {
    const { portfolio } = service({ walletBalances: null, lamports: 0n, balances, multi: new CoinGeckoError("down", "network") });
    const result = await portfolio.get(ADDRESS, { badges: false });
    expect(result.totalUsd).toBeNull();
    expect(result.holdings.every((h) => h.valueUsd === null)).toBe(true);
    expect(portfolioMessage(result, "watch").text).toContain("Total value: <b>unknown</b>");
  });

  it("an empty wallet is an empty list, not an error", async () => {
    const { portfolio } = service({ walletBalances: null, lamports: 0n, balances: [] });
    const result = await portfolio.get(ADDRESS);
    expect(result.holdings).toEqual([]);
    expect(portfolioMessage(result, "signed").text).toContain("holds no SOL and no tokens that I can see");
  });
});
