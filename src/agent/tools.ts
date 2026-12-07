import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { RISK_LEVEL } from "../alexa/voice.js";
import { TtlCache } from "../coingecko/cache.js";
import { CoinGeckoError, type CoinGeckoClient, type OhlcvTimeframe } from "../coingecko/client.js";
import { num, topPoolsOf } from "../coingecko/normalize.js";
import { TokenNotFoundError } from "../coingecko/tokenFacts.js";
import type { RawIncludedToken, RawMarketCoin, RawPoolListResponse } from "../coingecko/types.js";
import { formatAge, formatChangePct, formatCount, formatSharePct, formatSignedUsd, formatUsd, shortAddress } from "../format.js";
import type { Candidate } from "../resolve/rank.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import type { RiskReport, Verdict } from "../risk/types.js";
import { tokenLabel, type Assessed, type GeckoGuard, type LookupResult } from "../service.js";
import { SOL_MINT, type BaseAsset } from "../solana/constants.js";
import { formatAmountNumber } from "../trade/amounts.js";
import type { TradeOrigin, TradeRequest, TradeUnit } from "../trade/types.js";
import type { TokenFacts } from "../types.js";
import { hasNotablePnl, type Portfolio } from "../wallet/portfolio.js";

/**
 * The agent's tools: thin wrappers over the resolver, the risk engine and the
 * Coingecko client. The model chooses which to call; these functions decide
 * what it gets to see.
 *
 * Two of them touch the user's wallet. `wallet_portfolio` reads it.
 * `prepare_trade` puts a trade card in the chat and nothing more: no tool here
 * signs, sends or executes anything, and none could, because the server holds
 * no key. A trade only happens when the user approves the card in their own
 * wallet app.
 *
 * Every result is compact JSON with numbers already formatted the way the
 * cards show them ("$129.7K", "40.7%"), so the model copies instead of
 * calculating, and the number guard can trace each figure back to a result.
 * A verdict appears only in results built from the deterministic risk engine.
 */

export const TOOL_NAMES = {
  check: "check_token",
  compare: "compare_tokens",
  search: "search_tokens",
  trending: "trending_solana",
  history: "token_price_history",
  movers: "solana_top_movers",
  category: "solana_category_top",
  topTraders: "token_top_winners",
  bigTrades: "token_whale_activity",
  newTokens: "new_solana_tokens",
  news: "token_news",
  mood: "market_mood",
  portfolio: "wallet_portfolio",
  walletTrades: "wallet_recent_activity",
  prepareTrade: "prepare_trade",
} as const;

/**
 * Kinds of coin the category tool knows, and where each comes from on
 * Coingecko. Only memes have a Solana list of their own; the others are the
 * theme's list narrowed to the coins in the Solana ecosystem list.
 */
export const SOLANA_CATEGORIES = {
  ai: { label: "AI", ids: ["artificial-intelligence", "ai-agents"], solanaOnly: false },
  meme: { label: "Meme", ids: ["solana-meme-coins"], solanaOnly: true },
  defi: { label: "DeFi", ids: ["decentralized-finance-defi"], solanaOnly: false },
  depin: { label: "DePIN", ids: ["depin"], solanaOnly: false },
  gaming: { label: "Gaming", ids: ["gaming"], solanaOnly: false },
  rwa: { label: "Real-world asset", ids: ["real-world-assets-rwa"], solanaOnly: false },
  stablecoins: { label: "Stablecoin", ids: ["stablecoins"], solanaOnly: false },
  liquid_staking: { label: "Liquid staking", ids: ["liquid-staking-tokens"], solanaOnly: false },
  dex: { label: "Decentralized exchange", ids: ["decentralized-exchange"], solanaOnly: false },
} as const satisfies Record<string, { label: string; ids: readonly string[]; solanaOnly: boolean }>;
/**
 * Every Coingecko list the category and movers tools read, 250 coins each.
 * The app refetches them as they expire (src/index.ts), so a spoken question
 * never waits on a cold list.
 */
export const MARKET_LIST_IDS: readonly string[] = [...new Set(["solana-ecosystem", ...Object.values(SOLANA_CATEGORIES).flatMap((c) => c.ids)])];
const CATEGORY_KEYS = Object.keys(SOLANA_CATEGORIES) as [keyof typeof SOLANA_CATEGORIES, ...Array<keyof typeof SOLANA_CATEGORIES>];
const CATEGORY_RANKINGS = ["market_cap", "volume_24h", "change_24h"] as const;
const CATEGORY_RANKING_LABEL: Record<(typeof CATEGORY_RANKINGS)[number], string> = { market_cap: "market cap", volume_24h: "24h trading volume", change_24h: "24h price change" };

/** Tools that read or act on one chat's wallet. They need to know which chat is asking, and are never cached. */
export const WALLET_TOOLS: ReadonlySet<string> = new Set([TOOL_NAMES.portfolio, TOOL_NAMES.walletTrades, TOOL_NAMES.prepareTrade]);

const TRADE_UNITS = ["USD", "EUR", "GBP", "SOL", "USDC", "TOKEN", "PERCENT"] as const satisfies readonly TradeUnit[];

const TOKEN_QUERY = "Token name, ticker (e.g. BONK) or Solana contract address, as the user gave it.";

type ToolDefinition = Anthropic.Beta.BetaTool;

/** Strict schemas: every property required, no extra keys, no numeric limits (those are clamped in code). */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: TOOL_NAMES.check,
    description:
      "Gecko Guard's safety check of ONE Solana token: the risk verdict (green/yellow/red) from the deterministic rule engine, " +
      "the reasons behind it, and key facts (price, 24h change, liquidity, holders, biggest wallets, age, creator permissions, Coingecko listing). " +
      "Call it whenever the user asks whether a token is safe, risky, legit or a scam, asks whether to buy it, or asks what a token is or how it is doing. " +
      "This and compare_tokens are the only sources of a verdict.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: TOKEN_QUERY } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.compare,
    description:
      "Runs the same safety check on 2 to 4 Solana tokens at once and returns them side by side (verdict, main concerns, key facts). " +
      "Call it when the user compares tokens or asks which of several is safer or riskier.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { queries: { type: "array", items: { type: "string" }, description: `2 to 4 tokens. Each: ${TOKEN_QUERY}` } },
      required: ["queries"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.search,
    description:
      "Lists the Solana tokens that use a given name or ticker, most established first, with contract addresses. No verdicts. " +
      "Call it when the user asks which tokens exist under a name, how many share it, or needs to tell look-alikes apart.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Token name or ticker to search for, e.g. PEPE." } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.trending,
    description:
      "Tokens in the trading pools that are trending on Solana right now (Coingecko onchain data): price, 24h change, 24h volume, pool age. " +
      "Trending means attention, not safety, and returns no verdicts. Call it for questions like what is trending, hot or popular on Solana today.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { limit: { type: "integer", description: "How many tokens to return, 1 to 10. Use 5 unless the user asks for another number." } },
      required: ["limit"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.history,
    description:
      "Price history summary for ONE Solana token over the last N days: start and end price, percent change, high, low, traded volume, best and worst day. " +
      "Call it for questions about how a token has done over a day, week, month or longer. It returns no verdict.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: TOKEN_QUERY },
        days: { type: "integer", description: "Days to look back, 1 to 180. Today or 24 hours = 1, a week = 7, a month = 30." },
      },
      required: ["query", "days"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.movers,
    description:
      "Biggest 24h gainers and losers among the largest Coingecko-listed coins in the Solana ecosystem, with price, 24h and 7d change. " +
      "Call it for questions about top gainers, losers or biggest movers on Solana. It returns no verdicts.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { limit: { type: "integer", description: "How many gainers and how many losers, 1 to 10. Use 5 unless the user asks for another number." } },
      required: ["limit"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.category,
    description:
      "The largest Coingecko-listed coins of ONE kind in the Solana ecosystem (AI, meme, DeFi, DePIN, gaming, real-world assets, stablecoins, liquid staking, exchanges), " +
      "with price, market cap, 24h volume, 24h and 7d change. Call it for questions like the top Solana AI tokens, the biggest Solana meme coins or the best performing Solana DeFi coins. " +
      "It returns no verdicts.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...CATEGORY_KEYS], description: "The kind of coin. ai covers AI and AI agent coins; rwa is real-world assets; dex is decentralized exchanges." },
        rank_by: { type: "string", enum: [...CATEGORY_RANKINGS], description: "market_cap for top or biggest, volume_24h for most traded, change_24h for best performing today. Use market_cap unless the user asks otherwise." },
        limit: { type: "integer", description: "How many coins to return, 1 to 10. Use 5 unless the user asks for another number." },
      },
      required: ["category", "rank_by", "limit"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.topTraders,
    description:
      "The wallets that made the most money trading ONE Solana token (Coingecko onchain data): profit already taken by selling, how much each bought and sold, and whether it still holds the token. " +
      "Call it for questions like who made the most on a token, who the top traders or biggest winners are, or whether the big winners have sold. It returns no verdict.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: TOKEN_QUERY },
        limit: { type: "integer", description: "How many traders to return, 1 to 10. Use 5 unless the user asks for another number." },
      },
      required: ["query", "limit"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.bigTrades,
    description:
      "The large trades of ONE Solana token in the last 24 hours, across all its trading pools: how many big buys and big sells, the dollars on each side, and the biggest single trades. " +
      "Call it for questions like are whales buying or selling a token, were there any big trades, or who is dumping it. It returns no verdict and says nothing about the future price.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: TOKEN_QUERY },
        min_usd: { type: "integer", description: "Smallest trade to count, in US dollars. Use 0 to let the tool pick a size that suits the token. Only when the user names an amount, pass it (100 to 1000000)." },
      },
      required: ["query", "min_usd"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.newTokens,
    description:
      "Tokens that started trading on Solana in the last N hours and already have real money, trading and holders behind them, most traded first: price, 24h change, volume, pool size, age and how many wallets traded. " +
      "Call it for questions like what new tokens launched today, what is new on Solana, or the newest coins. New tokens are the riskiest kind; it returns no verdicts.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        max_age_hours: { type: "integer", description: "How new, in hours, 1 to 168. Today = 24, this week = 168. Use 24 unless the user says otherwise." },
        limit: { type: "integer", description: "How many tokens to return, 1 to 10. Use 5 unless the user asks for another number." },
      },
      required: ["max_age_hours", "limit"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.news,
    description:
      "Recent news about ONE Coingecko-listed coin: headlines from news sites and Coingecko's own short summaries of what happened. " +
      "Call it for questions like why is a token up or down, what happened to it, or any news on it. It returns no verdict, and unlisted tokens have no news.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: TOKEN_QUERY } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.mood,
    description:
      "The mood of the whole crypto market right now: Coingecko's fear and greed index (0 to 100) today, a week ago and a month ago, plus the total market value and its 24h change. " +
      "Call it for questions like how is the market, is the market scared or greedy, or is everything down today. It takes no input.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: TOOL_NAMES.portfolio,
    description:
      "What the user's own connected Solana wallet holds: total value and each holding with its amount and dollar value (Coingecko data), " +
      "what they paid on average and the gain or loss since for tokens they bought in a swap, the profit already taken by selling, " +
      "plus Gecko Guard's quick risk rating for the biggest tokens. Read-only. " +
      "Call it when the user asks about their own wallet, portfolio, holdings, balance, bags, or whether they are up or down. It takes no input.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: TOOL_NAMES.walletTrades,
    description:
      "The latest swaps made by the user's own connected Solana wallet in the last 7 days (Coingecko onchain data): what was given, what was received, the dollar value and when. Read-only. " +
      "Call it when the user asks what they traded, bought or sold recently, or for their trade history. It takes no input.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: TOOL_NAMES.prepareTrade,
    description:
      "Prepares a buy or sell as a TRADE CARD in the user's chat: Gecko Guard checks the token, takes a live Jupiter quote and shows the costs with approve buttons. " +
      "It executes nothing and cannot: a trade only happens if the user then approves the card in their own wallet app. " +
      "Call it ONLY when the user's current message is a direct order to buy or sell, with the amount stated in that message " +
      "(for example \"buy $5 of it\" or \"sell half of that\" about a token from this conversation). " +
      "Never call it for a question such as \"should I buy X?\", for a hint, or on your own initiative, and never choose or change an amount yourself.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        side: { type: "string", enum: ["buy", "sell"], description: "buy or sell, as the user said." },
        token: { type: "string", description: `The token to buy or sell. ${TOKEN_QUERY} Prefer the contract address when the conversation has one.` },
        amount: { type: "number", description: "The amount exactly as the user stated it. For \"half\" use 50 with unit PERCENT, for \"all\" use 100 with unit PERCENT." },
        unit: {
          type: "string",
          enum: [...TRADE_UNITS],
          description: "Unit of the amount: USD dollars, EUR euros, GBP pounds, SOL, USDC, TOKEN for units of the token itself, PERCENT for a share of the user's holding (sell only).",
        },
        pay_with: { type: "string", enum: ["SOL", "USDC"], description: "For a buy, what to pay with. For a sell, what to receive. SOL unless the user said USDC." },
      },
      required: ["side", "token", "amount", "unit", "pay_with"],
      additionalProperties: false,
    },
  },
];

// ------------------------------------------------------------------ inputs

const QuerySchema = z.string().trim().min(1).max(100);
const InputSchemas = {
  [TOOL_NAMES.check]: z.object({ query: QuerySchema }),
  [TOOL_NAMES.compare]: z.object({ queries: z.array(QuerySchema).min(2).max(4) }),
  [TOOL_NAMES.search]: z.object({ query: QuerySchema }),
  [TOOL_NAMES.trending]: z.object({ limit: z.number().int() }),
  [TOOL_NAMES.history]: z.object({ query: QuerySchema, days: z.number().int() }),
  [TOOL_NAMES.movers]: z.object({ limit: z.number().int() }),
  [TOOL_NAMES.category]: z.object({ category: z.enum(CATEGORY_KEYS), rank_by: z.enum(CATEGORY_RANKINGS), limit: z.number().int() }),
  [TOOL_NAMES.topTraders]: z.object({ query: QuerySchema, limit: z.number().int() }),
  [TOOL_NAMES.bigTrades]: z.object({ query: QuerySchema, min_usd: z.number().int() }),
  [TOOL_NAMES.newTokens]: z.object({ max_age_hours: z.number().int(), limit: z.number().int() }),
  [TOOL_NAMES.news]: z.object({ query: QuerySchema }),
  [TOOL_NAMES.mood]: z.object({}),
  [TOOL_NAMES.portfolio]: z.object({}),
  [TOOL_NAMES.walletTrades]: z.object({}),
  [TOOL_NAMES.prepareTrade]: z.object({
    side: z.enum(["buy", "sell"]),
    token: QuerySchema,
    amount: z.number().positive().finite(),
    unit: z.enum(TRADE_UNITS),
    pay_with: z.enum(["SOL", "USDC"]),
  }),
} as const;

type ToolName = keyof typeof InputSchemas;

function isToolName(name: string): name is ToolName {
  return Object.hasOwn(InputSchemas, name);
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));

// ----------------------------------------------------------------- results

/** A token the risk engine assessed during this turn. Front-ends use these for buttons and fallbacks. */
export interface CheckedToken {
  /** Name or ticker it was looked up by; null for an address. */
  query: string | null;
  assessed: Assessed;
  /** How many Solana tokens use that name, including this one (1 for an address). */
  sameNameCount: number;
}

/**
 * What a tool result looks like on a screen (an Alexa card): a titled list,
 * with pictures. It travels beside the result and the model never sees it.
 */
export interface ToolDisplay {
  title: string;
  subtitle?: string;
  /** Picture for the header: a token's own image. */
  imageUrl?: string | null;
  /** Up to three headline numbers. */
  stats?: Array<{ label: string; value: string; change?: string }>;
  rows: Array<{ rank?: number; label: string; value?: string; change?: string; tag?: string; imageUrl?: string | null }>;
}

export interface ToolOutcome {
  /** JSON text handed to the model. */
  content: string;
  isError: boolean;
  /** Tokens this call ran the risk engine on. */
  checked: CheckedToken[];
  display?: ToolDisplay;
  /**
   * The whole answer in one or two plain sentences, built here from the same
   * numbers as `content`. Only tools whose result has one natural reading give
   * it. The voice path can speak it as it is, without asking the model.
   */
  summary?: string;
}

/** Who is asking. Set by the front-end for each message; the model cannot supply or change it. */
export interface ToolContext {
  /** The Telegram chat the message came from. Wallet tools refuse without it. */
  chatId?: number | undefined;
  /** The user's message for this turn, as typed. `prepare_trade` checks the order against it. */
  userText?: string | undefined;
}

export interface AgentTools {
  definitions: ToolDefinition[];
  /** Never rejects: a failure comes back as an error result the model can read. */
  run(name: string, input: unknown, context?: ToolContext): Promise<ToolOutcome>;
}

/**
 * The wallet side of the app, as the agent sees it (the trade desk implements
 * this). `propose` can only put a card in the chat. There is no method here
 * that signs or sends a trade, so no tool can.
 */
export interface AgentWalletAccess {
  portfolioData(chatId: number): Promise<{ portfolio: Portfolio; mode: "signed" | "watch" } | null>;
  /** The address of the chat's wallet, without loading what it holds. Null when none is connected. Optional: without it the portfolio is loaded for the address. */
  walletAddress?(chatId: number): Promise<string | null>;
  propose(chatId: number, request: TradeRequest, origin: TradeOrigin): Promise<"card" | "needs_wallet" | "refused" | "unavailable">;
}

export interface AgentToolsDeps {
  guard: Pick<GeckoGuard, "lookup" | "resolve">;
  client: Pick<
    CoinGeckoClient,
    | "getTrendingPools"
    | "getTokenOhlcv"
    | "getPoolOhlcv"
    | "getToken"
    | "getCoinsMarkets"
    | "supportsTokenOhlcv"
    | "getTopTraders"
    | "getTokenTrades"
    | "getNewPools"
    | "getCoinNews"
    | "getCoinInsights"
    | "getGlobal"
    | "getFearAndGreed"
    | "getWalletTrades"
    | "getTokensMulti"
  >;
  /** Wallet, portfolio and trade cards. Without it the two wallet tools answer "not set up". */
  wallet?: AgentWalletAccess | null;
  now?: () => Date;
  /** How long an identical call is answered from memory. */
  cacheTtlMs?: number;
  onError?: (tool: string, message: string) => void;
}

// ------------------------------------------------------------- trade gate

/** What an order starts with, once any lead-in is removed. An order is an instruction: it begins with the verb. */
const ORDER_START: Record<"buy" | "sell", RegExp> = {
  buy: /^(buy|purchase|get me|grab|ape|swap|invest|put)\b/,
  sell: /^(sell|dump|cash out|swap|exit|get rid of|offload)\b/,
};
/** "ok,", "yes please", "go ahead and": words people put in front of an instruction. */
const LEAD_IN_RE = /^(?:(?:please|pls|ok|okay|yes|yeah|yep|sure|alright|right|so|then|and|now|hey|well|great|cool|fine|just|go ahead(?: and)?|let's|lets|let us)[\s,.!]+)+/;
/** "can you", "I want to", "I'd like to": a request for the thing that follows. */
const REQUEST_RE = /^(?:(?:can|could|would|will) you|i(?: would|'d) like(?: you)? to|i want(?: you)? to|i wanna|i need to|i'll|i will)\s+/;
const PORTION_WORDS: ReadonlyArray<readonly [number, RegExp]> = [
  [100, /\b(all|everything|entire|whole)\b/i],
  [50, /\bhalf\b/i],
  [25, /\b(a )?quarter\b/i],
];

/**
 * True when the user's own message for this turn is an instruction to buy (or
 * sell): "buy $5 of it", "ok, sell half", "can you buy $5 of that".
 * Anything that merely mentions buying ("should I buy it?", "is it a good buy
 * at $5", "what happens if I sell") is not. This is the code's check, not the
 * model's: a trade card is never prepared because the model thought it a good idea.
 */
export function isExplicitOrder(userText: string, side: "buy" | "sell"): boolean {
  const instruction = userText
    .trim()
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(LEAD_IN_RE, "")
    .replace(REQUEST_RE, "")
    .replace(LEAD_IN_RE, "");
  return ORDER_START[side].test(instruction);
}

/** True when the amount the model passed is one the user actually stated in this message. */
export function amountWasStated(userText: string, amount: number, unit: TradeUnit): boolean {
  const numbers = (userText.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  if (numbers.some((n) => Math.abs(n - amount) <= Math.abs(amount) * 1e-9)) return true;
  return unit === "PERCENT" && PORTION_WORDS.some(([percent, re]) => percent === amount && re.test(userText));
}

const TRADE_NOTE = {
  card:
    "A trade card with a live quote, the costs, the risk check and approve buttons was sent to the chat as a separate message. " +
    "NOTHING has been bought or sold. The trade only happens if the user approves it in their own wallet app. " +
    "Tell the user that in one or two sentences. Do not state prices or amounts yourself: the card has them.",
  needs_wallet:
    "No trade was prepared: the user has no wallet connected that can trade. A message with connect buttons was sent to the chat. Tell the user to connect their wallet and then send the order again.",
  refused:
    "No trade was prepared. The reason was sent to the chat as a separate message (for example a limit, too little balance, or no route). Tell the user to read it. Do not guess the reason.",
  unavailable: "No trade was prepared: buying and selling are not switched on for this bot. A message saying so was sent to the chat.",
} as const;

export const TOOL_CACHE_TTL_MS = 60_000;
/** Category id on Coingecko for the movers tool. */
export const SOLANA_CATEGORY = "solana-ecosystem";
/**
 * How many pages of 250 Solana coins (largest first) a themed list is matched
 * against. One: the second page took over four seconds in live runs, which a
 * spoken answer does not have, and the first is the list the movers tool
 * already keeps warm.
 */
const SOLANA_PAGES_FOR_CATEGORY = 1;
const MOVERS_MIN_VOLUME_USD = 100_000;
const MAX_HISTORY_DAYS = 180;
const MAX_REASONS_PER_GROUP = 5;
/**
 * Floors for the new-token list. Ours, set on 7 Dec 2026 from live results:
 * without them the list is pools with a few dollars in them, and even with
 * them some entries showed millions in volume from about ten wallets, which
 * is one party trading with itself. So a pool also needs this many wallets
 * trading in 24h before it is shown.
 */
const NEW_TOKENS_FLOORS = { minReserveUsd: 20_000, minVolume24hUsd: 20_000, minHolders: 500 } as const;
const NEW_TOKENS_MIN_TRADERS = 50;
const MAX_NEW_TOKEN_AGE_HOURS = 168;
/** The token-trades endpoint returns at most this many trades. */
const TRADES_PAGE_SIZE = 300;
const BIG_TRADE_FLOOR_USD = { min: 100, max: 1_000_000 } as const;
/**
 * When the user names no amount, the tool picks one: trades of $10K or more
 * if the token had at least ten of them in the day, otherwise $1K or more.
 * Both are asked for at once and the smaller list is only waited for when it
 * is needed. Measured on 7 Dec 2026: for a busy token (JUP) the $1K list is a
 * full page of 300 trades reaching back 13 hours and takes 1.6 seconds, while
 * its $10K list is 25 trades over the whole day in half a second; for BONK and
 * WIF the $10K list is empty and the $1K list has about 20 trades. A spoken
 * answer has no 1.6 seconds to spare.
 */
const AUTO_TRADE_FLOORS_USD = { big: 10_000, small: 1_000, enoughBigTrades: 10 } as const;
/** Ends every ready-made summary of past trading. */
const WHAT_HAPPENED = "This shows what happened, not where the price goes next.";
const plural = (count: number, one: string, many: string): string => `${formatCount(count)} ${count === 1 ? one : many}`;
const MAX_WALLET_TRADES = 10;
const DAY_MS = 86_400_000;

const RATED_BY = "Gecko Guard's own rule engine. Not a Coingecko rating and not financial advice.";

function yesNo(state: TokenFacts["mintAuthority"]): string {
  return state === "yes" ? "yes" : state === "no" ? "no" : "unknown";
}

function ageText(facts: TokenFacts): string {
  const since = facts.oldestPoolCreatedAt ?? facts.launchpad?.completedAt ?? null;
  return since === null ? "unknown" : `at least ${formatAge(since, new Date(facts.fetchedAt))}`;
}

function keyFacts(facts: TokenFacts): Record<string, string> {
  const out: Record<string, string> = {
    price: formatUsd(facts.priceUsd),
    change_24h: formatChangePct(facts.priceChange24hPct),
    liquidity: formatUsd(facts.liquidityUsd),
    volume_24h: formatUsd(facts.volume24hUsd),
    market_cap: formatUsd(facts.marketCapUsd),
    fully_diluted_value: formatUsd(facts.fdvUsd),
    holders: formatCount(facts.holderCount),
    top10_wallets_share: formatSharePct(facts.top10HolderPct),
    age: ageText(facts),
    creator_can_make_new_tokens: yesNo(facts.mintAuthority),
    creator_can_freeze_tokens: yesNo(facts.freezeAuthority),
    listed_on_coingecko: facts.coingeckoListed === null ? "unknown" : facts.coingeckoListed ? "yes" : "no",
  };
  if (facts.marketCapRank !== null) out["coingecko_market_cap_rank"] = `#${formatCount(facts.marketCapRank)}`;
  const trend = facts.holderTrend ?? null;
  if (trend && trend.change7dPct !== null) out["holders_change_7_days"] = formatChangePct(trend.change7dPct);
  if (trend && trend.change30dPct !== null) out["holders_change_30_days"] = formatChangePct(trend.change30dPct);
  return out;
}

function verdictFields(report: RiskReport): Record<string, string> {
  const display = VERDICT_DISPLAY[report.verdict];
  return {
    verdict: report.verdict,
    verdict_label: `${display.emoji} ${display.label}`,
    verdict_spoken: RISK_LEVEL[report.verdict],
    risk_score: `${report.score} out of 100, higher is riskier`,
    summary: report.headline,
  };
}

function reasonTexts(report: RiskReport, ...levels: Array<RiskReport["reasons"][number]["level"]>): string[] {
  return report.reasons
    .filter((r) => levels.includes(r.level))
    .slice(0, MAX_REASONS_PER_GROUP)
    .map((r) => r.text);
}

type AssessedLookup = Extract<LookupResult, { kind: "assessed" }>;

function fullSummary(found: AssessedLookup): Record<string, unknown> {
  const { facts, report } = found.assessed;
  const others = Math.max(0, found.ranked.length - 1);
  const out: Record<string, unknown> = {
    token: tokenLabel(facts),
    contract_address: facts.mint,
    ...verdictFields(report),
    warning_signs: reasonTexts(report, "critical", "danger"),
    cautions: reasonTexts(report, "caution"),
    good_signs: reasonTexts(report, "good"),
    could_not_check: reasonTexts(report, "unknown"),
    other_facts: reasonTexts(report, "info"),
    facts: keyFacts(facts),
  };
  if (found.query !== null && others > 0) {
    out["same_name"] = `${formatCount(others)} other Solana ${others === 1 ? "token uses" : "tokens use"} the name "${found.query}". This is the most established one.`;
  }
  if (found.otherChainCount > 0) out["other_blockchains"] = `${formatCount(found.otherChainCount)} Coingecko-listed coins share this ticker on other blockchains (not covered).`;
  const gaps = [...found.notes, ...facts.dataGaps];
  if (gaps.length > 0) out["data_gaps"] = gaps;
  out["rated_by"] = RATED_BY;
  out["as_of"] = facts.fetchedAt;
  return out;
}

function shortSummary(found: AssessedLookup): Record<string, unknown> {
  const { facts, report } = found.assessed;
  const concerns = report.reasons.filter((r) => r.level === "critical" || r.level === "danger" || r.level === "caution").slice(0, 3);
  const others = Math.max(0, found.ranked.length - 1);
  return {
    token: tokenLabel(facts),
    contract_address: facts.mint,
    ...verdictFields(report),
    main_concerns: concerns.map((r) => r.text),
    facts: keyFacts(facts),
    ...(found.query !== null && others > 0 ? { same_name_tokens_on_solana: formatCount(others + 1) } : {}),
  };
}

function checkedOf(found: AssessedLookup): CheckedToken {
  return { query: found.query, assessed: found.assessed, sameNameCount: Math.max(1, found.ranked.length) };
}

function notFound(query: string, otherChainCount: number): Record<string, unknown> {
  return {
    found: false,
    query,
    message:
      `No Solana token called "${query}" was found.` +
      (otherChainCount > 0 ? ` Coingecko lists ${formatCount(otherChainCount)} coins with that ticker on other blockchains, which are not covered.` : "") +
      " The user can check the spelling or paste the contract address.",
  };
}

function candidateRow(candidate: Candidate, rank: number): Record<string, unknown> {
  const { facts } = candidate;
  const flags = candidate.risk.reasons.filter((r) => r.level === "critical" || r.level === "danger").slice(0, 2).map((r) => r.short);
  return {
    rank,
    token: tokenLabel(facts),
    contract_address: facts.mint,
    listed_on_coingecko: facts.coingeckoListed ? "yes" : "no",
    liquidity: formatUsd(facts.liquidityUsd),
    holders: formatCount(facts.holderCount),
    volume_24h: formatUsd(facts.volume24hUsd),
    ...(flags.length > 0 ? { red_flags: flags } : {}),
  };
}

/** Plain-English, key-free description of a failure, for the model to pass on. */
function failureMessage(err: unknown): string {
  if (err instanceof TokenNotFoundError) return "No trading data was found for that token on Solana.";
  if (err instanceof CoinGeckoError) {
    switch (err.kind) {
      case "rate_limit":
        return "The data source is rate limited right now. Ask the user to try again in a minute.";
      case "auth":
      case "plan":
        return "The data source rejected the request because of a setup problem on Gecko Guard's side.";
      case "timeout":
      case "network":
      case "server":
        return "The data source is not answering right now. Ask the user to try again in a moment.";
      default:
        return "The data source could not answer that request.";
    }
  }
  return "The lookup failed.";
}

const STABLE_OR_BASE_SYMBOLS = new Set(["SOL", "WSOL", "USDC", "USDT", "USDS", "PYUSD", "USD1"]);

function mintOfRef(id: string | undefined): string | null {
  if (!id) return null;
  return id.startsWith("solana_") ? id.slice("solana_".length) : id;
}

export interface TrendingRow {
  rank: number;
  token: string;
  contract_address: string;
  price: string;
  change_24h: string;
  volume_24h: string;
  trades_24h: string;
  pool_size: string;
  pool_age: string;
  listed_on_coingecko: string;
}

function trendingRows(res: RawPoolListResponse, limit: number, now: Date): TrendingRow[] {
  const tokens = new Map<string, RawIncludedToken>();
  for (const item of res.included ?? []) if (item.type === "token") tokens.set(item.id, item);
  const seen = new Set<string>();
  const rows: TrendingRow[] = [];
  for (const pool of res.data ?? []) {
    if (rows.length >= limit) break;
    const ref = pool.relationships?.base_token?.data;
    const mint = mintOfRef(ref?.id);
    if (!ref || !mint || seen.has(mint)) continue;
    const token = tokens.get(ref.id)?.attributes;
    const symbol = token?.symbol?.trim() ?? null;
    if (symbol && STABLE_OR_BASE_SYMBOLS.has(symbol.toUpperCase())) continue;
    seen.add(mint);
    const a = pool.attributes;
    const tx = a.transactions?.h24;
    const trades = typeof tx?.buys === "number" && typeof tx?.sells === "number" ? tx.buys + tx.sells : null;
    rows.push({
      rank: rows.length + 1,
      token: tokenLabel({ name: token?.name ?? null, symbol, mint }),
      contract_address: mint,
      price: formatUsd(num(a.base_token_price_usd)),
      change_24h: formatChangePct(num(a.price_change_percentage?.h24)),
      volume_24h: formatUsd(num(a.volume_usd?.h24)),
      trades_24h: formatCount(trades),
      pool_size: formatUsd(num(a.reserve_in_usd)),
      pool_age: a.pool_created_at && !Number.isNaN(Date.parse(a.pool_created_at)) ? formatAge(a.pool_created_at, now) : "unknown",
      listed_on_coingecko: token?.coingecko_coin_id ? "yes" : "no",
    });
  }
  return rows;
}

export interface NewTokenRow extends TrendingRow {
  wallets_trading_24h: string;
}

/** Rows for the new-token list: one per token, without stablecoins and SOL, and without pools only a few wallets trade in. */
function newTokenRows(res: RawPoolListResponse, limit: number, now: Date): Array<NewTokenRow & { imageUrl: string | null }> {
  const images = new Map<string, string | null>();
  for (const item of res.included ?? []) if (item.type === "token") images.set(item.id, item.attributes.image_url ?? null);
  const traders = new Map<string, number>();
  for (const pool of res.data ?? []) {
    const mint = mintOfRef(pool.relationships?.base_token?.data?.id);
    const count = pool.attributes.transactions?.h24?.unique_traders;
    if (mint && typeof count === "number" && !traders.has(mint)) traders.set(mint, count);
  }
  const busy: RawPoolListResponse = {
    data: (res.data ?? []).filter((pool) => {
      const mint = mintOfRef(pool.relationships?.base_token?.data?.id);
      return mint !== null && (traders.get(mint) ?? 0) >= NEW_TOKENS_MIN_TRADERS;
    }),
    ...(res.included ? { included: res.included } : {}),
  };
  return trendingRows(busy, limit, now).map((row) => ({
    ...row,
    wallets_trading_24h: formatCount(traders.get(row.contract_address) ?? null),
    imageUrl: images.get(`solana_${row.contract_address}`) ?? null,
  }));
}

/** One line of text from a field somebody else wrote: no line breaks, and not too long. */
function clean(text: string | null | undefined, max: number): string | null {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** "extreme_fear" -> "extreme fear". */
function moodWords(sentiment: string | null | undefined): string | null {
  const words = (sentiment ?? "").replace(/_/g, " ").trim().toLowerCase();
  return words || null;
}

function moodText(value: number | null | undefined, sentiment: string | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const words = moodWords(sentiment);
  return `${formatCount(value)} out of 100${words ? ` (${words})` : ""}`;
}

function dayLabel(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

type Candle = [number, number, number, number, number, number];

function historySummary(candles: Candle[], timeframe: OhlcvTimeframe, days: number): Record<string, unknown> {
  // The API answers newest first.
  const ordered = [...candles].sort((x, y) => x[0] - y[0]);
  const first = ordered[0];
  const last = ordered.at(-1);
  if (!first || !last) return {};
  const start = first[1];
  const end = last[4];
  const high = Math.max(...ordered.map((c) => c[2]));
  const low = Math.min(...ordered.map((c) => c[3]));
  const volume = ordered.reduce((sum, c) => sum + (Number.isFinite(c[5]) ? c[5] : 0), 0);
  const out: Record<string, unknown> = {
    period: days === 1 ? "last 24 hours" : `last ${days} days`,
    from: dayLabel(first[0]),
    to: dayLabel(last[0]),
    start_price: formatUsd(start),
    end_price: formatUsd(end),
    change_over_period: start > 0 ? formatChangePct(((end - start) / start) * 100) : "unknown",
    highest_price: formatUsd(high),
    lowest_price: formatUsd(low),
    traded_volume: formatUsd(volume),
  };
  if (timeframe === "day" && ordered.length >= 3) {
    const moves = ordered.filter((c) => c[1] > 0).map((c) => ({ day: dayLabel(c[0]), pct: ((c[4] - c[1]) / c[1]) * 100 }));
    const best = moves.reduce((a, b) => (b.pct > a.pct ? b : a));
    const worst = moves.reduce((a, b) => (b.pct < a.pct ? b : a));
    out["best_day"] = `${best.day}: ${formatChangePct(best.pct)}`;
    out["worst_day"] = `${worst.day}: ${formatChangePct(worst.pct)}`;
  }
  if (timeframe === "day" && ordered.length < days) {
    out["note"] = `Only ${ordered.length} ${ordered.length === 1 ? "day" : "days"} of trading data exist for this token, so the period is shorter than asked.`;
  }
  return out;
}

// ------------------------------------------------------------------ factory

export function createAgentTools(deps: AgentToolsDeps): AgentTools {
  const { guard, client } = deps;
  const now = deps.now ?? (() => new Date());
  const cache = new TtlCache<ToolOutcome>(200);
  const ttl = deps.cacheTtlMs ?? TOOL_CACHE_TTL_MS;

  const ok = (payload: unknown, checked: CheckedToken[] = [], display?: ToolDisplay, summary?: string): ToolOutcome => ({
    content: JSON.stringify(payload),
    isError: false,
    checked,
    ...(display ? { display } : {}),
    ...(summary ? { summary } : {}),
  });
  const fail = (message: string): ToolOutcome => ({ content: JSON.stringify({ error: message }), isError: true, checked: [] });
  const wallet = deps.wallet ?? null;
  const NO_CHAT = "This is only available in a private Telegram chat with the bot. By voice the user can say: what's in my wallet, or: buy $5 of BONK.";

  /** A token the user named, as the one-token tools need it. */
  interface TokenRef {
    mint: string;
    name: string;
    coinId: string | null;
    imageUrl: string | null;
    /** How many other Solana tokens use the name. */
    sameName: number;
  }
  /** Resolves a name, ticker or address to one token, or to the result to hand back when there is none. */
  const findToken = async (query: string): Promise<TokenRef | ToolOutcome> => {
    const resolution = await guard.resolve(query);
    if (resolution.kind === "empty") return fail("No token was given.");
    if (resolution.kind === "not_found") return ok(notFound(resolution.query, resolution.otherChainCount));
    if (resolution.kind === "candidates") {
      const { facts } = resolution.top;
      return { mint: facts.mint, name: tokenLabel(facts), coinId: facts.coingeckoCoinId, imageUrl: facts.imageUrl ?? null, sameName: resolution.alternatives.length };
    }
    const token = (await client.getToken(resolution.mint))?.data?.attributes ?? null;
    return {
      mint: resolution.mint,
      name: token ? tokenLabel({ name: token.name ?? null, symbol: token.symbol ?? null, mint: resolution.mint }) : resolution.mint,
      coinId: token?.coingecko_coin_id ?? null,
      imageUrl: token?.image_url ?? null,
      sameName: 0,
    };
  };
  const isOutcome = (value: TokenRef | ToolOutcome): value is ToolOutcome => "content" in value;
  const sameNameNote = (token: TokenRef) =>
    token.sameName > 0 ? { same_name: `${formatCount(token.sameName)} other Solana ${token.sameName === 1 ? "token uses" : "tokens use"} this name. This is the most established one.` } : {};

  const handlers: { [K in ToolName]: (input: z.infer<(typeof InputSchemas)[K]>, context: ToolContext) => Promise<ToolOutcome> } = {
    async wallet_portfolio(_input, context) {
      if (!wallet) return fail("Wallets are not set up on this bot.");
      if (context.chatId === undefined) return fail(NO_CHAT);
      const found = await wallet.portfolioData(context.chatId);
      if (!found) {
        return ok({ connected: false, message: "The user has not connected a wallet. They can send /wallet to connect one, or /wallet <address> to watch one." });
      }
      const { portfolio, mode } = found;
      const pnl = portfolio.pnl ?? null;
      return ok({
        connected: true,
        wallet_mode: mode === "signed" ? "connected and verified" : "watch-only (cannot trade)",
        total_value: formatUsd(portfolio.totalUsd),
        different_assets_held: formatCount(portfolio.totalHoldings),
        holdings: portfolio.holdings.slice(0, 12).map((h) => ({
          token: tokenLabel({ name: h.name, symbol: h.symbol, mint: h.mint }),
          contract_address: h.native ? "native SOL" : h.mint,
          amount: h.amount === null ? "unknown" : formatAmountNumber(h.amount),
          value: h.valueUsd === null ? "no price available" : formatUsd(h.valueUsd),
          change_24h: formatChangePct(h.change24hPct),
          ...(hasNotablePnl(h) ? { average_price_paid: formatUsd(h.avgBuyPriceUsd), gain_or_loss_since_bought: formatSignedUsd(h.unrealizedPnlUsd) } : {}),
          ...(h.verdict ? { quick_risk_rating: `${VERDICT_DISPLAY[h.verdict].emoji} ${VERDICT_DISPLAY[h.verdict].label}` } : {}),
        })),
        ...(portfolio.unvalued > 0 ? { tokens_without_a_price: formatCount(portfolio.unvalued) } : {}),
        ...(pnl && pnl.unrealizedUsd !== null
          ? { gain_or_loss_on_current_holdings: `${formatSignedUsd(pnl.unrealizedUsd)}, over the ${formatCount(pnl.holdingsWithCost)} holdings that have a buy price` }
          : {}),
        ...(pnl && pnl.realizedUsd !== null ? { profit_or_loss_already_taken_by_selling: formatSignedUsd(pnl.realizedUsd) } : {}),
        ...(pnl ? { profit_and_loss_note: "Buy prices and profit taken come from Coingecko's reading of this wallet's swaps on Solana. A gain or loss is today's value against the average price paid. Tokens sent or airdropped to the wallet have no buy price and no figure. Past results say nothing about the future." } : {}),
        note: "Values are from Coingecko data. A quick risk rating is Gecko Guard's own; it is not a full check and not advice. Use check_token for a full verdict. Do not add the values up yourself.",
        as_of: portfolio.fetchedAt,
      });
    },

    async wallet_recent_activity(_input, context) {
      if (!wallet) return fail("Wallets are not set up on this bot.");
      if (context.chatId === undefined) return fail(NO_CHAT);
      const address = wallet.walletAddress ? await wallet.walletAddress(context.chatId) : ((await wallet.portfolioData(context.chatId))?.portfolio.address ?? null);
      if (!address) {
        return ok({ connected: false, message: "The user has not connected a wallet. They can send /wallet to connect one, or /wallet <address> to watch one." });
      }
      const res = await client.getWalletTrades(address, MAX_WALLET_TRADES * 2);
      if (res === null) return ok({ connected: true, message: "Trade history is not available for this wallet right now." });
      const at = now();
      const swaps = (res.data ?? []).flatMap((t) => {
        const a = t.attributes;
        if (!a?.from_token_address || !a.to_token_address || !a.block_timestamp || Number.isNaN(Date.parse(a.block_timestamp))) return [];
        return [{ from: a.from_token_address, to: a.to_token_address, gave: num(a.from_token_amount), got: num(a.to_token_amount), usd: num(a.volume_in_usd), at: a.block_timestamp, dex: a.pool_dex ?? null }];
      });
      if (swaps.length === 0) return ok({ connected: true, trades: [], message: "This wallet made no swaps on Solana in the last 7 days." });
      const shown = swaps.slice(0, MAX_WALLET_TRADES);
      // The trades only carry addresses: one more call puts names on them.
      const names = new Map<string, string>([[SOL_MINT, "SOL"]]);
      const unknown = [...new Set(shown.flatMap((s) => [s.from, s.to]))].filter((mint) => !names.has(mint));
      if (unknown.length > 0) {
        try {
          for (const token of (await client.getTokensMulti(unknown)).data ?? []) {
            const symbol = token.attributes.symbol?.trim() || token.attributes.name?.trim();
            if (token.attributes.address && symbol) names.set(token.attributes.address, symbol.slice(0, 20));
          }
        } catch (err) {
          deps.onError?.(TOOL_NAMES.walletTrades, err instanceof Error ? `names: ${err.message}` : String(err));
        }
      }
      const side = (mint: string, amount: number | null) => `${amount === null ? "an unknown amount of" : formatAmountNumber(amount)} ${names.get(mint) ?? shortAddress(mint)}`;
      return ok({
        connected: true,
        period: "last 7 days",
        showing: `the ${formatCount(shown.length)} most recent swaps`,
        trades: shown.map((s) => ({
          when: `${formatAge(s.at, at)} ago`,
          gave: side(s.from, s.gave),
          received: side(s.to, s.got),
          value: formatUsd(s.usd),
          ...(s.dex ? { exchange: s.dex } : {}),
        })),
        note: "Swaps made by the user's wallet, from Coingecko onchain data. Transfers in and out are not swaps and are not listed. Do not add the values up yourself.",
        as_of: at.toISOString(),
      });
    },

    async token_top_winners({ query, limit }) {
      const n = clamp(limit, 1, 10);
      const token = await findToken(query);
      if (isOutcome(token)) return token;
      const res = await client.getTopTraders(token.mint, n);
      const traders = (res?.data?.attributes?.traders ?? []).filter((t) => typeof t.address === "string" && t.address.length > 0).slice(0, n);
      if (traders.length === 0) {
        return ok({
          token: token.name,
          contract_address: token.mint,
          found: true,
          message: "No top-trader data is available for this token. Coingecko has it for tokens created after September 2023, and not for stablecoins or wrapped SOL.",
        });
      }
      const rows = traders.map((t, i) => {
        const balance = num(t.token_balance);
        const open = num(t.unrealized_pnl_usd);
        const knownAs = clean(t.label ?? t.name, 40);
        return {
          rank: i + 1,
          wallet: shortAddress(t.address ?? ""),
          ...(knownAs ? { known_as: knownAs } : {}),
          profit_taken_by_selling: formatSignedUsd(num(t.realized_pnl_usd)),
          bought: `${formatUsd(num(t.total_buy_usd))} in ${formatCount(t.total_buy_count)} buys`,
          sold: `${formatUsd(num(t.total_sell_usd))} in ${formatCount(t.total_sell_count)} sells`,
          still_holds_it: balance === null ? "unknown" : balance > 0 ? "yes" : "no",
          ...(open !== null ? { gain_or_loss_on_what_it_still_holds: formatSignedUsd(open) } : {}),
        };
      });
      return ok(
        {
          token: token.name,
          contract_address: token.mint,
          what: "The wallets with the most profit taken from trading this token, biggest first (Coingecko onchain data, in beta)",
          traders: rows,
          ...sameNameNote(token),
          note: "These are the biggest winners, often bots and market makers that trade thousands of times. Most traders are not on this list, and their profit says nothing about what a new buyer would make. No verdict here: use check_token for one.",
          as_of: now().toISOString(),
        },
        [],
        {
          title: `Top traders of ${token.name}`.slice(0, 48),
          subtitle: "Profit already taken by selling. Not a verdict",
          imageUrl: token.imageUrl,
          rows: rows.slice(0, 6).map((r) => ({ rank: r.rank, label: r.known_as ?? r.wallet, value: r.profit_taken_by_selling, ...(r.still_holds_it === "yes" ? { tag: "HOLDS" } : {}) })),
        },
      );
    },

    async token_whale_activity({ query, min_usd }) {
      const token = await findToken(query);
      if (isOutcome(token)) return token;
      let floor: number;
      let res: Awaited<ReturnType<typeof client.getTokenTrades>>;
      if (min_usd > 0) {
        floor = clamp(min_usd, BIG_TRADE_FLOOR_USD.min, BIG_TRADE_FLOOR_USD.max);
        res = await client.getTokenTrades(token.mint, floor, "1d");
      } else {
        const small = client.getTokenTrades(token.mint, AUTO_TRADE_FLOORS_USD.small, "1d");
        small.catch(() => undefined);
        const big = await client.getTokenTrades(token.mint, AUTO_TRADE_FLOORS_USD.big, "1d");
        const enough = (big?.data ?? []).filter((t) => t.attributes?.is_anomalous !== true).length >= AUTO_TRADE_FLOORS_USD.enoughBigTrades;
        floor = enough ? AUTO_TRADE_FLOORS_USD.big : AUTO_TRADE_FLOORS_USD.small;
        res = enough ? big : await small;
      }
      if (res === null) return ok({ token: token.name, contract_address: token.mint, found: true, message: "Trade-by-trade data is not available for this token." });
      const at = now();
      const trades = (res.data ?? []).flatMap((t) => {
        const a = t.attributes;
        if (!a || a.is_anomalous === true || !a.block_timestamp || Number.isNaN(Date.parse(a.block_timestamp))) return [];
        // `kind` is from the pool's point of view. The token being received is the one being bought.
        const side = a.to_token_address === token.mint ? ("buy" as const) : a.from_token_address === token.mint ? ("sell" as const) : null;
        const usd = num(a.volume_in_usd);
        if (side === null || usd === null) return [];
        return [{ side, usd, at: a.block_timestamp, wallet: a.tx_from_address ?? null, dex: a.pool_dex ?? null }];
      });
      const first = trades[0];
      if (!first) {
        const message = `No single trade of ${formatUsd(floor)} or more was made in the last 24 hours.`;
        return ok({ token: token.name, contract_address: token.mint, found: true, message, as_of: at.toISOString() }, [], undefined, `${token.name} had no single trade of ${formatUsd(floor)} or more in the last 24 hours.`);
      }
      const buys = trades.filter((t) => t.side === "buy");
      const sells = trades.filter((t) => t.side === "sell");
      const total = (list: typeof trades) => list.reduce((sum, t) => sum + t.usd, 0);
      const bought = total(buys);
      const sold = total(sells);
      const oldest = trades.reduce((min, t) => (Date.parse(t.at) < Date.parse(min) ? t.at : min), first.at);
      const capped = (res.data?.length ?? 0) >= TRADES_PAGE_SIZE;
      const biggest = [...trades].sort((a, b) => b.usd - a.usd).slice(0, 5);
      const lean = bought > sold ? "More buying than selling." : sold > bought ? "More selling than buying." : "Buying and selling were about even.";
      const summary =
        `${lean} In the last ${capped ? formatAge(oldest, at) : "24 hours"}, ${token.name} had ${plural(buys.length, "buy", "buys")} of ${formatUsd(floor)} or more, ` +
        `worth ${formatUsd(bought)} in total, and ${plural(sells.length, "sell", "sells")} worth ${formatUsd(sold)}. ${WHAT_HAPPENED}`;
      return ok(
        {
          token: token.name,
          contract_address: token.mint,
          covers: capped
            ? `the ${formatCount(trades.length)} most recent trades of ${formatUsd(floor)} or more, going back ${formatAge(oldest, at)}. There were more before that.`
            : `every trade of ${formatUsd(floor)} or more in the last 24 hours`,
          big_buys: `${formatCount(buys.length)}, worth ${formatUsd(bought)} in total`,
          big_sells: `${formatCount(sells.length)}, worth ${formatUsd(sold)} in total`,
          more_money_went_into: bought > sold ? "buying" : sold > bought ? "selling" : "neither side",
          biggest_trades: biggest.map((t) => ({
            side: t.side,
            value: formatUsd(t.usd),
            when: `${formatAge(t.at, at)} ago`,
            wallet: t.wallet ? shortAddress(t.wallet) : "unknown",
            ...(t.dex ? { exchange: t.dex } : {}),
          })),
          ...sameNameNote(token),
          note: "What large wallets did across all of this token's trading pools. It says nothing about where the price goes next, and it is not a verdict: use check_token for one.",
          as_of: at.toISOString(),
        },
        [],
        {
          title: `Big trades of ${token.name}`.slice(0, 48),
          subtitle: `${formatUsd(floor)} or more. Not a verdict`,
          imageUrl: token.imageUrl,
          stats: [
            { label: "BOUGHT", value: formatUsd(bought) },
            { label: "SOLD", value: formatUsd(sold) },
          ],
          rows: biggest.map((t) => ({ label: `${t.side === "buy" ? "Buy" : "Sell"}, ${formatAge(t.at, at)} ago`, value: formatUsd(t.usd) })),
        },
        summary,
      );
    },

    async new_solana_tokens({ max_age_hours, limit }) {
      const hours = clamp(max_age_hours, 1, MAX_NEW_TOKEN_AGE_HOURS);
      const n = clamp(limit, 1, 10);
      const res = await client.getNewPools({ maxAgeHours: hours, ...NEW_TOKENS_FLOORS });
      if (res === null) return ok({ tokens: [], message: "The list of new tokens is not available right now." });
      const at = now();
      const rows = newTokenRows(res, n, at);
      const window = hours === 1 ? "the last hour" : `the last ${formatCount(hours)} hours`;
      if (rows.length === 0) return ok({ tokens: [], message: `No token that started trading in ${window} passes the filters yet.` });
      return ok(
        {
          what: `Tokens whose trading pool was created in ${window}, most traded first (Coingecko onchain data)`,
          filters: `Only pools with at least ${formatUsd(NEW_TOKENS_FLOORS.minReserveUsd)} in them, ${formatUsd(NEW_TOKENS_FLOORS.minVolume24hUsd)} traded in 24h, ${formatCount(NEW_TOKENS_FLOORS.minHolders)} holders and ${formatCount(NEW_TOKENS_MIN_TRADERS)} wallets trading.`,
          tokens: rows.map(({ imageUrl: _image, ...row }) => row),
          note: "Brand-new tokens are the riskiest kind: many lose nearly all their value within days, and passing these filters does not make one safe. No verdicts here: use check_token for one.",
          as_of: at.toISOString(),
        },
        [],
        {
          title: "New on Solana",
          subtitle: `Started trading in ${window}. Very risky`,
          rows: rows.map((r) => ({ rank: r.rank, label: r.token, value: r.price, ...(r.change_24h !== "unknown" ? { change: r.change_24h } : {}), imageUrl: r.imageUrl })),
        },
      );
    },

    async token_news({ query }) {
      const token = await findToken(query);
      if (isOutcome(token)) return token;
      if (!token.coinId) {
        return ok({
          token: token.name,
          contract_address: token.mint,
          found: true,
          listed_on_coingecko: "no",
          message: "This token is not listed on Coingecko, so there is no news coverage for it here. News about unlisted tokens found elsewhere is often promotion.",
        });
      }
      const [newsR, insightsR] = await Promise.allSettled([client.getCoinNews(token.coinId, 5), client.getCoinInsights(token.coinId, 3)]);
      if (newsR.status === "rejected" && insightsR.status === "rejected") throw newsR.reason;
      const at = now();
      const when = (posted: string | null | undefined) => (posted && !Number.isNaN(Date.parse(posted)) ? `${formatAge(posted, at)} ago` : "unknown");
      const headlines = (newsR.status === "fulfilled" ? (newsR.value ?? []) : []).flatMap((item) => {
        const title = clean(item.title, 160);
        return title ? [{ headline: title, source: clean(item.source_name, 40) ?? "unknown", published: when(item.posted_at) }] : [];
      });
      const summaries = (insightsR.status === "fulfilled" ? (insightsR.value ?? []) : []).flatMap((item) => {
        const title = clean(item.title, 160);
        return title ? [{ title, summary: clean(item.description, 320) ?? "", published: when(item.posted_at) }] : [];
      });
      if (headlines.length === 0 && summaries.length === 0) {
        return ok({ token: token.name, contract_address: token.mint, found: true, message: "Coingecko has no recent news about this coin." });
      }
      return ok(
        {
          token: token.name,
          contract_address: token.mint,
          ...(summaries.length > 0 ? { coingecko_summaries: summaries } : {}),
          ...(headlines.length > 0 ? { headlines } : {}),
          ...sameNameNote(token),
          note: "Headlines come from news sites collected by Coingecko and are not checked by Gecko Guard. Pass on only what is written here, say where it comes from, and do not draw a conclusion about the price. News is not a verdict: use check_token for one.",
          as_of: at.toISOString(),
        },
        [],
        {
          title: `News on ${token.name}`.slice(0, 48),
          subtitle: "From Coingecko. Not checked by Gecko Guard",
          imageUrl: token.imageUrl,
          rows: [...summaries.map((s) => ({ label: s.title, value: s.published })), ...headlines.map((h) => ({ label: h.headline, value: h.source }))].slice(0, 5),
        },
      );
    },

    async market_mood() {
      const [globalR, chartR] = await Promise.allSettled([client.getGlobal(), client.getFearAndGreed(30)]);
      if (globalR.status === "rejected" && chartR.status === "rejected") throw globalR.reason;
      const global = globalR.status === "fulfilled" ? (globalR.value.data ?? null) : null;
      const chart = (chartR.status === "fulfilled" ? (chartR.value?.fear_and_greed ?? []) : [])
        .filter((row) => Array.isArray(row) && typeof row[0] === "number" && typeof row[1] === "number")
        .sort((a, b) => a[0] - b[0]);
      const latest = chart.at(-1) ?? null;
      const today = moodText(global?.fear_and_greed_index?.value, global?.fear_and_greed_index?.sentiment) ?? (latest ? moodText(latest[1], latest[2]) : null);
      /** The chart's reading nearest to N days before its newest one, if there is one within a day and a half. */
      const back = (days: number): string | null => {
        if (!latest) return null;
        const target = latest[0] - days * DAY_MS;
        const row = chart.reduce<(typeof chart)[number] | null>((best, r) => (best === null || Math.abs(r[0] - target) < Math.abs(best[0] - target) ? r : best), null);
        return row && Math.abs(row[0] - target) <= 1.5 * DAY_MS ? moodText(row[1], row[2]) : null;
      };
      const weekAgo = back(7);
      const monthAgo = back(29);
      const marketCap = global?.total_market_cap?.["usd"] ?? null;
      const change = global?.market_cap_change_percentage_24h_usd ?? null;
      if (today === null && marketCap === null) return ok({ message: "Market mood data is not available right now." });
      return ok(
        {
          what: "The mood of the whole crypto market, from Coingecko",
          ...(today ? { fear_and_greed_today: today } : {}),
          ...(weekAgo ? { fear_and_greed_a_week_ago: weekAgo } : {}),
          ...(monthAgo ? { fear_and_greed_a_month_ago: monthAgo } : {}),
          scale: "0 means extreme fear, 100 means extreme greed",
          total_crypto_market_value: formatUsd(marketCap),
          market_value_change_24h: formatChangePct(change),
          note: "The index describes how nervous or eager traders are across all of crypto. It is not a signal to buy or sell, and it says nothing about any one token.",
          as_of: now().toISOString(),
        },
        [],
        {
          title: "Crypto market mood",
          subtitle: "Coingecko fear and greed index. Not a signal",
          stats: [...(today ? [{ label: "TODAY", value: today.split(" out of")[0] ?? today }] : []), { label: "MARKET", value: formatUsd(marketCap), ...(change !== null ? { change: formatChangePct(change) } : {}) }],
          rows: [
            ...(today ? [{ label: "Today", value: today }] : []),
            ...(weekAgo ? [{ label: "A week ago", value: weekAgo }] : []),
            ...(monthAgo ? [{ label: "A month ago", value: monthAgo }] : []),
          ],
        },
      );
    },

    async prepare_trade(input, context) {
      if (!wallet) return fail("Trading is not set up on this bot.");
      if (context.chatId === undefined) return fail(NO_CHAT);
      const said = context.userText ?? "";
      // The model asks; the code decides. Both checks read the user's own words for this turn.
      if (!isExplicitOrder(said, input.side)) {
        return fail(`Not prepared: the user's message is not a direct order to ${input.side}. Only prepare a trade when the user tells you to ${input.side} in their current message. Answer their question instead.`);
      }
      if (!amountWasStated(said, input.amount, input.unit)) {
        return fail("Not prepared: the amount must be stated by the user in their current message. Ask them to send the whole order, for example: buy $5 of BONK.");
      }
      const request: TradeRequest = { side: input.side, token: input.token, amount: input.amount, unit: input.unit, counter: input.pay_with as BaseAsset };
      const outcome = await wallet.propose(context.chatId, request, "agent");
      return ok({ status: outcome === "card" ? "trade_card_sent" : outcome === "needs_wallet" ? "wallet_needed" : "not_prepared", executed: false, note: TRADE_NOTE[outcome] });
    },

    async check_token({ query }) {
      const found = await guard.lookup(query);
      if (found.kind === "empty") return fail("No token was given.");
      if (found.kind === "not_found") return ok(notFound(found.query, found.otherChainCount));
      return ok({ found: true, ...fullSummary(found) }, [checkedOf(found)]);
    },

    async compare_tokens({ queries }) {
      const unique = [...new Set(queries.map((q) => q.trim()))];
      if (unique.length < 2) return fail("Give at least two different tokens to compare.");
      const settled = await Promise.allSettled(unique.map((q) => guard.lookup(q)));
      const checked: CheckedToken[] = [];
      const tokens = settled.map((result, i) => {
        const query = unique[i] ?? "";
        if (result.status === "rejected") return { query, found: false, message: failureMessage(result.reason) };
        const found = result.value;
        if (found.kind === "empty") return { query, found: false, message: "No token was given." };
        if (found.kind === "not_found") return notFound(found.query, found.otherChainCount);
        checked.push(checkedOf(found));
        return { query, found: true, ...shortSummary(found) };
      });
      return ok({ tokens, rated_by: RATED_BY, note: "Compare using these verdicts and facts only. Do not rank the tokens by anything else." }, checked);
    },

    async search_tokens({ query }) {
      const resolution = await guard.resolve(query);
      if (resolution.kind === "empty") return fail("No name was given.");
      if (resolution.kind === "mint") {
        return ok({ query, message: "That is a contract address, which identifies exactly one token. Use check_token on it." });
      }
      if (resolution.kind === "not_found") return ok(notFound(resolution.query, resolution.otherChainCount));
      const all = [resolution.top, ...resolution.alternatives];
      const shown = all.slice(0, 6);
      return ok(
        {
          query: resolution.query,
          tokens_on_solana_with_this_name: formatCount(all.length),
          showing: shown.length,
          candidates: shown.map((c, i) => candidateRow(c, i + 1)),
          ...(resolution.otherChainCount > 0 ? { coins_with_this_ticker_on_other_blockchains: formatCount(resolution.otherChainCount) } : {}),
          note: "Ordered by Gecko Guard, most established first. Anyone can create a token with any name; the contract address tells them apart. No verdicts here: use check_token with a contract address for one.",
        },
        [],
        {
          title: `Tokens named ${resolution.query.toUpperCase().slice(0, 24)}`,
          subtitle: `${formatCount(all.length)} on Solana, most established first`,
          rows: shown.map((c, i) => ({
            rank: i + 1,
            label: tokenLabel(c.facts),
            value: `${formatUsd(c.facts.liquidityUsd)} to trade`,
            ...(c.facts.coingeckoListed ? { tag: "LISTED" } : {}),
            imageUrl: c.facts.imageUrl ?? null,
          })),
        },
      );
    },

    async trending_solana({ limit }) {
      const n = clamp(limit, 1, 10);
      const res = await client.getTrendingPools("24h");
      const at = now();
      const rows = trendingRows(res, n, at);
      if (rows.length === 0) return ok({ tokens: [], message: "The trending list is empty right now." });
      return ok({
        what: "Tokens in the trading pools trending on Solana right now, in Coingecko's order",
        tokens: rows,
        note: "Trending measures attention, not safety. Many trending tokens are days old and very risky. No verdicts here: use check_token for one.",
        as_of: at.toISOString(),
      });
    },

    async token_price_history({ query, days }) {
      const span = clamp(days, 1, MAX_HISTORY_DAYS);
      const resolution = await guard.resolve(query);
      if (resolution.kind === "empty") return fail("No token was given.");
      if (resolution.kind === "not_found") return ok(notFound(resolution.query, resolution.otherChainCount));
      const mint = resolution.kind === "mint" ? resolution.mint : resolution.top.facts.mint;
      const label = resolution.kind === "mint" ? null : tokenLabel(resolution.top.facts);
      const timeframe: OhlcvTimeframe = span === 1 ? "hour" : "day";
      const count = span === 1 ? 24 : span;

      let res = await client.getTokenOhlcv(mint, timeframe, count);
      if (res === null) {
        // Demo plan (or the endpoint is not on our plan): use the token's top pool.
        let poolAddress = resolution.kind === "candidates" ? resolution.top.facts.pools[0]?.address : undefined;
        if (!poolAddress) {
          const token = await client.getToken(mint);
          poolAddress = token?.data ? topPoolsOf(token.data, token.included)[0]?.attributes.address : undefined;
        }
        res = poolAddress ? await client.getPoolOhlcv(poolAddress, mint, timeframe, count) : null;
      }
      const candles = (res?.data?.attributes?.ohlcv_list ?? []).filter((c): c is Candle => Array.isArray(c) && c.length >= 6 && c.every((v) => typeof v === "number"));
      const name = label ?? (res?.meta?.base ? tokenLabel({ name: res.meta.base.name ?? null, symbol: res.meta.base.symbol ?? null, mint }) : mint);
      if (candles.length === 0) {
        return ok({ token: name, contract_address: mint, found: true, message: "No price history is available for this token." });
      }
      const sameName = resolution.kind === "candidates" ? resolution.alternatives.length : 0;
      const summary = historySummary(candles, timeframe, span);
      const text = (key: string): string | null => (typeof summary[key] === "string" ? (summary[key] as string) : null);
      const stats = [
        { label: "NOW", value: text("end_price"), change: text("change_over_period") },
        { label: "HIGH", value: text("highest_price") },
        { label: "LOW", value: text("lowest_price") },
      ].flatMap((s) => (s.value ? [{ label: s.label, value: s.value, ...(s.change && s.change !== "unknown" ? { change: s.change } : {}) }] : []));
      const rows = [
        { label: "Price at the start", value: text("start_price") },
        { label: "Traded in that time", value: text("traded_volume") },
      ].flatMap((r) => (r.value ? [{ label: r.label, value: r.value }] : []));
      return ok(
        {
          token: name,
          contract_address: mint,
          ...summary,
          source: "Prices from the token's most actively traded pool on Solana, in US dollars.",
          ...(sameName > 0 ? { same_name: `${formatCount(sameName)} other Solana tokens use this name. This is the most established one.` } : {}),
          as_of: now().toISOString(),
        },
        [],
        {
          title: name,
          subtitle: `Price over the ${text("period") ?? "period"}`,
          stats,
          rows,
          ...(resolution.kind === "candidates" && resolution.top.facts.imageUrl ? { imageUrl: resolution.top.facts.imageUrl } : {}),
        },
      );
    },

    async solana_category_top({ category, rank_by, limit }) {
      const n = clamp(limit, 1, 10);
      const theme = SOLANA_CATEGORIES[category];
      let coins: RawMarketCoin[];
      if (theme.solanaOnly) {
        coins = (await Promise.all(theme.ids.map((id) => client.getCoinsMarkets(id, 250)))).flat();
      } else {
        // Coingecko has no "Solana AI" list: take the theme's coins that are also in its Solana ecosystem list.
        const [themed, solana] = await Promise.all([
          Promise.all(theme.ids.map((id) => client.getCoinsMarkets(id, 250))),
          Promise.all(Array.from({ length: SOLANA_PAGES_FOR_CATEGORY }, (_, page) => client.getCoinsMarkets(SOLANA_CATEGORY, 250, page + 1))),
        ]);
        const onSolana = new Set(solana.flat().map((c) => c.id));
        coins = themed.flat().filter((c) => onSolana.has(c.id));
      }
      const seen = new Set<string>();
      const unique = coins.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
      const change = (c: RawMarketCoin) => c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h ?? null;
      const score = (c: RawMarketCoin): number | null => (rank_by === "market_cap" ? c.market_cap : rank_by === "volume_24h" ? c.total_volume : change(c)) ?? null;
      const ranked = unique
        .filter((c) => typeof score(c) === "number" && Number.isFinite(score(c)) && (rank_by !== "change_24h" || (c.total_volume ?? 0) >= MOVERS_MIN_VOLUME_USD))
        .sort((a, b) => (score(b) as number) - (score(a) as number))
        .slice(0, n);
      if (ranked.length === 0) return ok({ coins: [], message: `No ${theme.label} coins with market data were found in Coingecko's Solana ecosystem list right now.` });
      const label = (c: RawMarketCoin) => tokenLabel({ name: c.name ?? null, symbol: c.symbol ? c.symbol.toUpperCase() : null, mint: "" });
      return ok(
        {
          scope: `${theme.label} coins in Coingecko's Solana ecosystem list, ranked by ${CATEGORY_RANKING_LABEL[rank_by]}`,
          coins: ranked.map((c, i) => ({
            rank: i + 1,
            coin: label(c),
            price: formatUsd(c.current_price),
            market_cap: formatUsd(c.market_cap),
            volume_24h: formatUsd(c.total_volume),
            change_24h: formatChangePct(change(c)),
            change_7d: formatChangePct(c.price_change_percentage_7d_in_currency),
          })),
          note: "Coingecko-listed coins only; some also exist on other blockchains. Size is not safety: use check_token for a verdict on one.",
          as_of: now().toISOString(),
        },
        [],
        {
          title: `Top Solana ${theme.label} coins`,
          subtitle: `By ${CATEGORY_RANKING_LABEL[rank_by]}. Size is not safety`,
          rows: ranked.map((c, i) => ({
            rank: i + 1,
            label: label(c),
            value: rank_by === "market_cap" ? formatUsd(c.market_cap) : rank_by === "volume_24h" ? formatUsd(c.total_volume) : formatUsd(c.current_price),
            change: formatChangePct(change(c)),
            imageUrl: c.image ?? null,
          })),
        },
      );
    },

    async solana_top_movers({ limit }) {
      const n = clamp(limit, 1, 10);
      const coins = await client.getCoinsMarkets(SOLANA_CATEGORY, 250);
      const rows = coins
        .map((c) => ({ coin: c, change: c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h ?? null }))
        .filter((r): r is { coin: (typeof coins)[number]; change: number } => typeof r.change === "number" && Number.isFinite(r.change) && (r.coin.total_volume ?? 0) >= MOVERS_MIN_VOLUME_USD);
      if (rows.length === 0) return ok({ gainers: [], losers: [], message: "No market data is available right now." });
      const row = ({ coin, change }: (typeof rows)[number]) => ({
        coin: tokenLabel({ name: coin.name ?? null, symbol: coin.symbol ? coin.symbol.toUpperCase() : null, mint: "" }),
        price: formatUsd(coin.current_price),
        change_24h: formatChangePct(change),
        change_7d: formatChangePct(coin.price_change_percentage_7d_in_currency),
        market_cap: formatUsd(coin.market_cap),
      });
      const sorted = [...rows].sort((a, b) => b.change - a.change);
      const gainers = sorted.filter((r) => r.change > 0).slice(0, n);
      const losers = sorted.filter((r) => r.change < 0).reverse().slice(0, n);
      const shown = (r: (typeof rows)[number]) => ({ label: row(r).coin, value: formatUsd(r.coin.current_price), change: formatChangePct(r.change), imageUrl: r.coin.image ?? null });
      return ok(
        {
          scope: `The ${formatCount(coins.length)} largest coins by market cap in Coingecko's Solana ecosystem category, with at least ${formatUsd(MOVERS_MIN_VOLUME_USD)} traded in 24h`,
          gainers: gainers.map(row),
          losers: losers.map(row),
          note: "Coingecko-listed coins only; some also exist on other blockchains. A big move is not a verdict: use check_token for one.",
          as_of: now().toISOString(),
        },
        [],
        { title: "Biggest movers on Solana", subtitle: "Price change in 24 hours. Not a verdict", rows: [...gainers.slice(0, 4).map(shown), ...losers.slice(0, 4).map(shown)] },
      );
    },
  };

  return {
    definitions: TOOL_DEFINITIONS,
    async run(name: string, input: unknown, context: ToolContext = {}): Promise<ToolOutcome> {
      if (!isToolName(name)) return fail(`Unknown tool "${name}".`);
      const parsed = InputSchemas[name].safeParse(input);
      if (!parsed.success) return fail(`Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);

      // Wallet tools answer for one chat and one of them has an effect: never from the cache.
      const cacheable = !WALLET_TOOLS.has(name);
      const key = `${name}:${JSON.stringify(parsed.data)}`;
      const hit = cacheable ? cache.get(key) : undefined;
      if (hit) return hit;
      try {
        const outcome = await (handlers[name] as (input: unknown, context: ToolContext) => Promise<ToolOutcome>)(parsed.data, context);
        if (!outcome.isError && cacheable) cache.set(key, outcome, ttl);
        return outcome;
      } catch (err) {
        deps.onError?.(name, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
        return fail(failureMessage(err));
      }
    },
  };
}

/** Verdicts the risk engine reported for the tokens checked this turn. */
export function verdictsOf(checked: readonly CheckedToken[]): Set<Verdict> {
  return new Set(checked.map((c) => c.assessed.report.verdict));
}
