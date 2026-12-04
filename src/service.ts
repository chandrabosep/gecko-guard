import type { CoinGeckoClient } from "./coingecko/client.js";
import { fetchTokenFacts } from "./coingecko/tokenFacts.js";
import type { Llm } from "./llm/client.js";
import { explainReport, type Explanation } from "./llm/explain.js";
import { parseIntent } from "./llm/intent.js";
import type { Intent } from "./llm/types.js";
import { silentLogger, type Logger } from "./logger.js";
import type { Candidate } from "./resolve/rank.js";
import type { Resolution, TokenResolver } from "./resolve/resolver.js";
import { assessRisk } from "./risk/engine.js";
import type { RiskReport } from "./risk/types.js";
import type { TokenFacts } from "./types.js";

/**
 * Front-end independent core. The Telegram bot and the Alexa skill both call
 * these methods.
 */

export interface TokenCheck {
  facts: TokenFacts;
  report: RiskReport;
  explanation: Explanation;
}

export type CheckResult =
  | { kind: "empty" }
  | { kind: "not_found"; query: string; otherChainCount: number; notes: string[] }
  | {
      kind: "report";
      check: TokenCheck;
      /** Set when the user typed a name/ticker instead of an address. */
      query: string | null;
      /** Other Solana tokens using the same name, most established first. */
      alternatives: Candidate[];
      otherChainCount: number;
      notes: string[];
    };

export interface Assessed {
  facts: TokenFacts;
  report: RiskReport;
}

/** `check` without the explanation step. */
export type LookupResult =
  | { kind: "empty" }
  | { kind: "not_found"; query: string; otherChainCount: number; notes: string[] }
  | {
      kind: "assessed";
      assessed: Assessed;
      /** Set when the user gave a name/ticker instead of an address. */
      query: string | null;
      /** Every Solana token using that name, most established first (the assessed one is first). Empty for an address. */
      ranked: Candidate[];
      otherChainCount: number;
      notes: string[];
    };

export function tokenLabel(facts: Pick<TokenFacts, "name" | "symbol" | "mint">): string {
  const { name, symbol } = facts;
  if (name && symbol && name.toLowerCase() !== symbol.toLowerCase()) return `${name} (${symbol})`;
  return name ?? symbol ?? "This token";
}

export interface GeckoGuardDeps {
  client: CoinGeckoClient;
  resolver: TokenResolver;
  llm: Llm | null;
  logger?: Logger;
  now?: () => Date;
}

export class GeckoGuard {
  private readonly logger: Logger;

  constructor(private readonly deps: GeckoGuardDeps) {
    this.logger = deps.logger ?? silentLogger;
  }

  get llmEnabled(): boolean {
    return this.deps.llm !== null;
  }

  parseIntent(text: string): Promise<Intent> {
    return parseIntent(text, {
      llm: this.deps.llm,
      onLlmError: (message) => this.logger.warn("intent: Claude failed, using regex", { message }),
    });
  }

  resolve(input: string): Promise<Resolution> {
    return this.deps.resolver.resolve(input);
  }

  /** Facts and deterministic verdict for a mint. No LLM call. */
  async assess(mint: string): Promise<Assessed> {
    const facts = await fetchTokenFacts(this.deps.client, mint, this.deps.now);
    return { facts, report: assessRisk(facts) };
  }

  /** Adds the friendly explanation (Claude when configured, template otherwise) to an assessment. */
  async explain(assessed: Assessed): Promise<TokenCheck> {
    const { facts, report } = assessed;
    const explanation = await explainReport(
      { tokenLabel: tokenLabel(facts), report },
      {
        llm: this.deps.llm,
        onLlmError: (message) => this.logger.warn("explain: Claude failed, using template", { message }),
        onRejected: (message) => this.logger.warn("explain: Claude output rejected, using template", { message }),
      },
    );
    return { facts, report, explanation };
  }

  /** Full check of one mint: facts, verdict, and the friendly explanation. */
  async checkMint(mint: string): Promise<TokenCheck> {
    return this.explain(await this.assess(mint));
  }

  /**
   * Name, ticker or mint address -> facts and deterministic verdict for the most
   * likely token, plus everything else that shares the name. No LLM call, so this
   * is the part the voice front-end waits for.
   */
  async lookup(input: string): Promise<LookupResult> {
    const resolution = await this.resolve(input);
    switch (resolution.kind) {
      case "empty":
        return { kind: "empty" };
      case "not_found":
        return resolution;
      case "mint":
        return { kind: "assessed", assessed: await this.assess(resolution.mint), query: null, ranked: [], otherChainCount: 0, notes: [] };
      case "candidates":
        return {
          kind: "assessed",
          assessed: await this.assess(resolution.top.facts.mint),
          query: resolution.query,
          ranked: [resolution.top, ...resolution.alternatives],
          otherChainCount: resolution.otherChainCount,
          notes: resolution.notes,
        };
    }
  }

  /** Name, ticker or mint address -> report on the most likely token, plus the alternatives. */
  async check(input: string): Promise<CheckResult> {
    const found = await this.lookup(input);
    if (found.kind !== "assessed") return found;
    return {
      kind: "report",
      check: await this.explain(found.assessed),
      query: found.query,
      alternatives: found.ranked.slice(1),
      otherChainCount: found.otherChainCount,
      notes: found.notes,
    };
  }
}
