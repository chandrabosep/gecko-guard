import type { Api } from "grammy";
import { TradeDesk } from "../../src/bot/desk.js";
import type { Candidate } from "../../src/resolve/rank.js";
import { assessRisk } from "../../src/risk/engine.js";
import type { Assessed, LookupResult } from "../../src/service.js";
import type { JupiterExecuteResult, JupiterOrder, OrderParams } from "../../src/solana/jupiter.js";
import type { ConfirmOutcome, TokenBalance } from "../../src/solana/rpc.js";
import { TradeService } from "../../src/trade/service.js";
import type { TradeLimits } from "../../src/trade/types.js";
import type { TokenFacts } from "../../src/types.js";
import { WalletConnector } from "../../src/wallet/connect.js";
import { PortfolioService } from "../../src/wallet/portfolio.js";
import { MemoryWalletStore } from "../../src/wallet/store.js";
import { healthyFacts } from "./facts.js";
import { order, RECORDED_SIMPLE_PRICE, RECORDED_WALLET, testWallet, toBase64, unsignedTransaction, type TestWallet } from "./solana.js";

/**
 * The whole wallet and trading side of the app, wired the way src/index.ts
 * wires it, with Jupiter, the RPC node and Coingecko replaced by stand-ins.
 * Front-end tests (bot, Alexa, agent tools, the wallet pages) build on this.
 */

export const BASE_URL = "https://gecko.example";
export const TEST_CHAT = 7;
export const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
/** A token the risk engine rates red. (Not called "scam": the message parser reads that word as a question about safety.) */
export const SCAM_MINT = "RugXCoin11111111111111111111111111111111111";

export const RED_FACTS: Partial<TokenFacts> = { liquidityUsd: 400, holderCount: 12, top10HolderPct: 97, mintAuthority: "yes", freezeAuthority: "yes", coingeckoListed: false };

export function assessedToken(overrides: Partial<TokenFacts> = {}): Assessed {
  const facts = healthyFacts({ mint: BONK_MINT, name: "Bonk", symbol: "BONK", priceUsd: 0.0000017, ...overrides });
  return { facts, report: assessRisk(facts) };
}

export interface TradingStackOptions {
  /** Whether the chat starts with a wallet, and of which kind. */
  wallet?: "signed" | "watch" | "none";
  /** No PUBLIC_BASE_URL: wallets cannot be connected and trades cannot be approved. */
  noPublicUrl?: boolean;
  tokens?: Record<string, Assessed>;
  balances?: TokenBalance[];
  orderWith?: (params: OrderParams, call: number) => Partial<JupiterOrder>;
  execute?: JupiterExecuteResult[];
  confirm?: ConfirmOutcome;
  limits?: Partial<TradeLimits>;
  /** What Coingecko's wallet endpoint answers. Null plays the Demo plan (no wallet endpoint). */
  walletBalances?: unknown;
  now?: () => number;
}

export interface SentMessage {
  method: "sendMessage" | "editMessageText";
  chatId: number;
  messageId: number;
  text: string;
  options: Record<string, unknown>;
}

type Button = { text: string; url?: string; callback_data?: string };

export function buttonsOf(message: { options?: Record<string, unknown>; payload?: Record<string, unknown> } | undefined): Button[] {
  const markup = (message?.options?.["reply_markup"] ?? message?.payload?.["reply_markup"]) as { inline_keyboard?: Button[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

/** The one-time token inside a wallet "browse" link on a button. */
export function tokenInLink(url: string | undefined): string {
  const page = decodeURIComponent((url ?? "").replace(/^https:\/\/(phantom\.com\/ul\/browse|solflare\.com\/ul\/v1\/browse)\//, "").split("?ref=")[0] ?? "");
  return new URL(page).searchParams.get("t") ?? "";
}

export function tradingStack(options: TradingStackOptions = {}) {
  const wallet: TestWallet = testWallet();
  const wallets = new MemoryWalletStore();
  const tokens: Record<string, Assessed> = {
    bonk: assessedToken(),
    rugx: assessedToken({ mint: SCAM_MINT, name: "Rug X", symbol: "RUGX", ...RED_FACTS }),
    ...options.tokens,
  };
  const calls = { lookups: [] as string[], orders: [] as OrderParams[], executes: [] as Array<{ signedTransaction: string; requestId: string }>, sends: [] as string[], assessed: [] as string[] };
  const unsigned = toBase64(unsignedTransaction({ signers: [wallet.publicKey] }));
  const executeScript = [...(options.execute ?? [])];
  const byMint = (mint: string) => Object.values(tokens).find((t) => t.facts.mint === mint);

  const guard = {
    lookup: async (query: string): Promise<LookupResult> => {
      calls.lookups.push(query);
      const hit = tokens[query.toLowerCase()] ?? byMint(query);
      if (!hit) return { kind: "not_found", query, otherChainCount: 0, notes: [] };
      return { kind: "assessed", assessed: hit, query, ranked: [{ facts: hit.facts, risk: hit.report } as unknown as Candidate], otherChainCount: 0, notes: [] };
    },
    assess: async (mint: string): Promise<Assessed> => {
      calls.assessed.push(mint);
      const hit = byMint(mint);
      if (!hit) throw new Error("unknown mint");
      return hit;
    },
  };
  const client = {
    getSimplePrice: async () => RECORDED_SIMPLE_PRICE,
    getToken: async (mint: string) => ({ data: { id: mint, type: "token" as const, attributes: { decimals: 5 } } }),
    getWalletBalances: async () => (options.walletBalances === undefined ? RECORDED_WALLET : options.walletBalances),
    getTokensMulti: async (mints: string[]) => ({
      data: mints.flatMap((mint) => {
        const hit = byMint(mint);
        return hit ? [{ id: mint, type: "token" as const, attributes: { address: mint, name: hit.facts.name, symbol: hit.facts.symbol, price_usd: String(hit.facts.priceUsd) } }] : [];
      }),
      included: [],
    }),
  };
  const jupiter = {
    order: async (params: OrderParams): Promise<JupiterOrder> => {
      calls.orders.push(params);
      return order({
        requestId: `req-${calls.orders.length}`,
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        inAmount: params.amount,
        slippageBps: params.slippageBps ?? 50,
        transaction: params.taker ? unsigned : null,
        ...options.orderWith?.(params, calls.orders.length),
      });
    },
    execute: async (params: { signedTransaction: string; requestId: string }): Promise<JupiterExecuteResult> => {
      calls.executes.push(params);
      return executeScript.shift() ?? { status: "Success", signature: "JupSig11111111111111111111111111111111111111", code: 0, error: null, totalInputAmount: 10_000_000n, totalOutputAmount: 32_000_000_000n };
    },
  };
  const rpc = {
    getBalance: async () => 2_000_000_000n,
    getTokenBalances: async () => options.balances ?? [],
    getBlockHeight: async () => 100,
    sendRawTransaction: async (signed: string) => {
      calls.sends.push(signed);
      return "RpcSig";
    },
    confirm: async () => options.confirm ?? ({ status: "confirmed" } as const),
  };

  const now = options.now ?? Date.now;
  const connector = options.noPublicUrl ? null : new WalletConnector({ store: wallets, publicBaseUrl: BASE_URL, now });
  const trades = options.noPublicUrl ? null : new TradeService({ guard, client: client as never, jupiter, rpc, wallets, now, ...(options.limits ? { limits: options.limits } : {}) });
  const portfolio = new PortfolioService({ client: client as never, rpc, assess: guard.assess, now });
  const desk = new TradeDesk({ wallets, portfolio, connector, trades, now });

  /** A stand-in for the bot's API, for tests that do not run the bot itself. */
  const sent: SentMessage[] = [];
  let nextMessageId = 100;
  const api = {
    sendMessage: async (chatId: number, text: string, opts: Record<string, unknown> = {}) => {
      const messageId = nextMessageId++;
      sent.push({ method: "sendMessage", chatId, messageId, text, options: opts });
      return { message_id: messageId };
    },
    editMessageText: async (chatId: number, messageId: number, text: string, opts: Record<string, unknown> = {}) => {
      sent.push({ method: "editMessageText", chatId, messageId, text, options: opts });
      return true;
    },
  } as unknown as Pick<Api, "sendMessage" | "editMessageText">;

  const ready = (async () => {
    const mode = options.wallet ?? "signed";
    if (mode !== "none") await wallets.set({ chatId: TEST_CHAT, address: wallet.address, mode, linkedAt: "2026-12-06T00:00:00.000Z" });
  })();

  return { wallet, wallets, guard, client, jupiter, rpc, connector, trades, portfolio, desk, calls, unsigned, api, sent, ready };
}
