import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { RISK_LEVEL } from "../alexa/voice.js";
import { TtlCache } from "../coingecko/cache.js";
import { CoinGeckoError, type CoinGeckoClient, type OhlcvTimeframe } from "../coingecko/client.js";
import { num, topPoolsOf } from "../coingecko/normalize.js";
import { TokenNotFoundError } from "../coingecko/tokenFacts.js";
import type { RawIncludedToken, RawMarketCoin, RawPoolListResponse } from "../coingecko/types.js";
import { formatAge, formatChangePct, formatCount, formatSharePct, formatUsd } from "../format.js";
import type { Candidate } from "../resolve/rank.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import type { RiskReport, Verdict } from "../risk/types.js";
import { tokenLabel, type Assessed, type GeckoGuard, type LookupResult } from "../service.js";
import type { BaseAsset } from "../solana/constants.js";
import { formatAmountNumber } from "../trade/amounts.js";
import type { TradeOrigin, TradeRequest, TradeUnit } from "../trade/types.js";
import type { TokenFacts } from "../types.js";
import type { Portfolio } from "../wallet/portfolio.js";

/**
 * The agent's tools: thin wrappers over the resolver, the risk engine and the
 * CoinGecko client. The model chooses which to call; these functions decide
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
  portfolio: "wallet_portfolio",
  prepareTrade: "prepare_trade",
} as const;

/**
 * Kinds of coin the category tool knows, and where each comes from on
 * CoinGecko. Only memes have a Solana list of their own; the others are the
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
 * Every CoinGecko list the category and movers tools read, 250 coins each.
 * The app refetches them as they expire (src/index.ts), so a spoken question
 * never waits on a cold list.
 */
export const MARKET_LIST_IDS: readonly string[] = [...new Set(["solana-ecosystem", ...Object.values(SOLANA_CATEGORIES).flatMap((c) => c.ids)])];
const CATEGORY_KEYS = Object.keys(SOLANA_CATEGORIES) as [keyof typeof SOLANA_CATEGORIES, ...Array<keyof typeof SOLANA_CATEGORIES>];
const CATEGORY_RANKINGS = ["market_cap", "volume_24h", "change_24h"] as const;
const CATEGORY_RANKING_LABEL: Record<(typeof CATEGORY_RANKINGS)[number], string> = { market_cap: "market cap", volume_24h: "24h trading volume", change_24h: "24h price change" };

/** Tools that read or act on one chat's wallet. They need to know which chat is asking, and are never cached. */
export const WALLET_TOOLS: ReadonlySet<string> = new Set([TOOL_NAMES.portfolio, TOOL_NAMES.prepareTrade]);

const TRADE_UNITS = ["USD", "EUR", "GBP", "SOL", "USDC", "TOKEN", "PERCENT"] as const satisfies readonly TradeUnit[];

const TOKEN_QUERY = "Token name, ticker (e.g. BONK) or Solana contract address, as the user gave it.";

type ToolDefinition = Anthropic.Beta.BetaTool;

/** Strict schemas: every property required, no extra keys, no numeric limits (those are clamped in code). */
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: TOOL_NAMES.check,
    description:
      "Gecko Guard's safety check of ONE Solana token: the risk verdict (green/yellow/red) from the deterministic rule engine, " +
      "the reasons behind it, and key facts (price, 24h change, liquidity, holders, biggest wallets, age, creator permissions, CoinGecko listing). " +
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
      "Tokens in the trading pools that are trending on Solana right now (CoinGecko onchain data): price, 24h change, 24h volume, pool age. " +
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
      "Biggest 24h gainers and losers among the largest CoinGecko-listed coins in the Solana ecosystem, with price, 24h and 7d change. " +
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
      "The largest CoinGecko-listed coins of ONE kind in the Solana ecosystem (AI, meme, DeFi, DePIN, gaming, real-world assets, stablecoins, liquid staking, exchanges), " +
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
    name: TOOL_NAMES.portfolio,
    description:
      "What the user's own connected Solana wallet holds: total value and each holding with its amount and dollar value (CoinGecko data), " +
      "plus Gecko Guard's quick risk rating for the biggest tokens. Read-only. " +
      "Call it when the user asks about their own wallet, portfolio, holdings, balance or bags. It takes no input.",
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
  [TOOL_NAMES.portfolio]: z.object({}),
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
  propose(chatId: number, request: TradeRequest, origin: TradeOrigin): Promise<"card" | "needs_wallet" | "refused" | "unavailable">;
}

export interface AgentToolsDeps {
  guard: Pick<GeckoGuard, "lookup" | "resolve">;
  client: Pick<CoinGeckoClient, "getTrendingPools" | "getTokenOhlcv" | "getPoolOhlcv" | "getToken" | "getCoinsMarkets" | "supportsTokenOhlcv">;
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
/** Category id on CoinGecko for the movers tool. */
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

const RATED_BY = "Gecko Guard's own rule engine. Not a CoinGecko rating and not financial advice.";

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
  if (found.otherChainCount > 0) out["other_blockchains"] = `${formatCount(found.otherChainCount)} CoinGecko-listed coins share this ticker on other blockchains (not covered).`;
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
      (otherChainCount > 0 ? ` CoinGecko lists ${formatCount(otherChainCount)} coins with that ticker on other blockchains, which are not covered.` : "") +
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

  const ok = (payload: unknown, checked: CheckedToken[] = [], display?: ToolDisplay): ToolOutcome => ({
    content: JSON.stringify(payload),
    isError: false,
    checked,
    ...(display ? { display } : {}),
  });
  const fail = (message: string): ToolOutcome => ({ content: JSON.stringify({ error: message }), isError: true, checked: [] });
  const wallet = deps.wallet ?? null;
  const NO_CHAT = "This is only available in a private Telegram chat with the bot. By voice the user can say: what's in my wallet, or: buy $5 of BONK.";

  const handlers: { [K in ToolName]: (input: z.infer<(typeof InputSchemas)[K]>, context: ToolContext) => Promise<ToolOutcome> } = {
    async wallet_portfolio(_input, context) {
      if (!wallet) return fail("Wallets are not set up on this bot.");
      if (context.chatId === undefined) return fail(NO_CHAT);
      const found = await wallet.portfolioData(context.chatId);
      if (!found) {
        return ok({ connected: false, message: "The user has not connected a wallet. They can send /wallet to connect one, or /wallet <address> to watch one." });
      }
      const { portfolio, mode } = found;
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
          ...(h.verdict ? { quick_risk_rating: `${VERDICT_DISPLAY[h.verdict].emoji} ${VERDICT_DISPLAY[h.verdict].label}` } : {}),
        })),
        ...(portfolio.unvalued > 0 ? { tokens_without_a_price: formatCount(portfolio.unvalued) } : {}),
        note: "Values are from CoinGecko data. A quick risk rating is Gecko Guard's own; it is not a full check and not advice. Use check_token for a full verdict. Do not add the values up yourself.",
        as_of: portfolio.fetchedAt,
      });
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
        what: "Tokens in the trading pools trending on Solana right now, in CoinGecko's order",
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
        // CoinGecko has no "Solana AI" list: take the theme's coins that are also in its Solana ecosystem list.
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
      if (ranked.length === 0) return ok({ coins: [], message: `No ${theme.label} coins with market data were found in CoinGecko's Solana ecosystem list right now.` });
      const label = (c: RawMarketCoin) => tokenLabel({ name: c.name ?? null, symbol: c.symbol ? c.symbol.toUpperCase() : null, mint: "" });
      return ok(
        {
          scope: `${theme.label} coins in CoinGecko's Solana ecosystem list, ranked by ${CATEGORY_RANKING_LABEL[rank_by]}`,
          coins: ranked.map((c, i) => ({
            rank: i + 1,
            coin: label(c),
            price: formatUsd(c.current_price),
            market_cap: formatUsd(c.market_cap),
            volume_24h: formatUsd(c.total_volume),
            change_24h: formatChangePct(change(c)),
            change_7d: formatChangePct(c.price_change_percentage_7d_in_currency),
          })),
          note: "CoinGecko-listed coins only; some also exist on other blockchains. Size is not safety: use check_token for a verdict on one.",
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
          scope: `The ${formatCount(coins.length)} largest coins by market cap in CoinGecko's Solana ecosystem category, with at least ${formatUsd(MOVERS_MIN_VOLUME_USD)} traded in 24h`,
          gainers: gainers.map(row),
          losers: losers.map(row),
          note: "CoinGecko-listed coins only; some also exist on other blockchains. A big move is not a verdict: use check_token for one.",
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
