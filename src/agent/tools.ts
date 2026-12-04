import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { RISK_LEVEL } from "../alexa/voice.js";
import { TtlCache } from "../coingecko/cache.js";
import { CoinGeckoError, type CoinGeckoClient, type OhlcvTimeframe } from "../coingecko/client.js";
import { num, topPoolsOf } from "../coingecko/normalize.js";
import { TokenNotFoundError } from "../coingecko/tokenFacts.js";
import type { RawIncludedToken, RawPoolListResponse } from "../coingecko/types.js";
import { formatAge, formatChangePct, formatCount, formatSharePct, formatUsd } from "../format.js";
import type { Candidate } from "../resolve/rank.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import type { RiskReport, Verdict } from "../risk/types.js";
import { tokenLabel, type Assessed, type GeckoGuard, type LookupResult } from "../service.js";
import type { TokenFacts } from "../types.js";

/**
 * The agent's tools: thin wrappers over the resolver, the risk engine and the
 * CoinGecko client. The model chooses which to call; these functions decide
 * what it gets to see.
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
} as const;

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

export interface ToolOutcome {
  /** JSON text handed to the model. */
  content: string;
  isError: boolean;
  /** Tokens this call ran the risk engine on. */
  checked: CheckedToken[];
}

export interface AgentTools {
  definitions: ToolDefinition[];
  /** Never rejects: a failure comes back as an error result the model can read. */
  run(name: string, input: unknown): Promise<ToolOutcome>;
}

export interface AgentToolsDeps {
  guard: Pick<GeckoGuard, "lookup" | "resolve">;
  client: Pick<CoinGeckoClient, "getTrendingPools" | "getTokenOhlcv" | "getPoolOhlcv" | "getToken" | "getCoinsMarkets" | "supportsTokenOhlcv">;
  now?: () => Date;
  /** How long an identical call is answered from memory. */
  cacheTtlMs?: number;
  onError?: (tool: string, message: string) => void;
}

export const TOOL_CACHE_TTL_MS = 60_000;
/** Category id on CoinGecko for the movers tool. */
export const SOLANA_CATEGORY = "solana-ecosystem";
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

function trendingRows(res: RawPoolListResponse, limit: number, now: Date): Array<Record<string, unknown>> {
  const tokens = new Map<string, RawIncludedToken>();
  for (const item of res.included ?? []) if (item.type === "token") tokens.set(item.id, item);
  const seen = new Set<string>();
  const rows: Array<Record<string, unknown>> = [];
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

  const ok = (payload: unknown, checked: CheckedToken[] = []): ToolOutcome => ({ content: JSON.stringify(payload), isError: false, checked });
  const fail = (message: string): ToolOutcome => ({ content: JSON.stringify({ error: message }), isError: true, checked: [] });

  const handlers: { [K in ToolName]: (input: z.infer<(typeof InputSchemas)[K]>) => Promise<ToolOutcome> } = {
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
      return ok({
        query: resolution.query,
        tokens_on_solana_with_this_name: formatCount(all.length),
        showing: shown.length,
        candidates: shown.map((c, i) => candidateRow(c, i + 1)),
        ...(resolution.otherChainCount > 0 ? { coins_with_this_ticker_on_other_blockchains: formatCount(resolution.otherChainCount) } : {}),
        note: "Ordered by Gecko Guard, most established first. Anyone can create a token with any name; the contract address tells them apart. No verdicts here: use check_token with a contract address for one.",
      });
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
      return ok({
        token: name,
        contract_address: mint,
        ...historySummary(candles, timeframe, span),
        source: "Prices from the token's most actively traded pool on Solana, in US dollars.",
        ...(sameName > 0 ? { same_name: `${formatCount(sameName)} other Solana tokens use this name. This is the most established one.` } : {}),
        as_of: now().toISOString(),
      });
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
      return ok({
        scope: `The ${formatCount(coins.length)} largest coins by market cap in CoinGecko's Solana ecosystem category, with at least ${formatUsd(MOVERS_MIN_VOLUME_USD)} traded in 24h`,
        gainers: sorted.filter((r) => r.change > 0).slice(0, n).map(row),
        losers: sorted.filter((r) => r.change < 0).reverse().slice(0, n).map(row),
        note: "CoinGecko-listed coins only; some also exist on other blockchains. A big move is not a verdict: use check_token for one.",
        as_of: now().toISOString(),
      });
    },
  };

  return {
    definitions: TOOL_DEFINITIONS,
    async run(name: string, input: unknown): Promise<ToolOutcome> {
      if (!isToolName(name)) return fail(`Unknown tool "${name}".`);
      const parsed = InputSchemas[name].safeParse(input);
      if (!parsed.success) return fail(`Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);

      const key = `${name}:${JSON.stringify(parsed.data)}`;
      const hit = cache.get(key);
      if (hit) return hit;
      try {
        const outcome = await (handlers[name] as (input: unknown) => Promise<ToolOutcome>)(parsed.data);
        if (!outcome.isError) cache.set(key, outcome, ttl);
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
