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
 * Front-end independent core: Telegram calls this today, the Alexa skill will
 * call the same methods later.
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
  async assess(mint: string): Promise<{ facts: TokenFacts; report: RiskReport }> {
    const facts = await fetchTokenFacts(this.deps.client, mint, this.deps.now);
    return { facts, report: assessRisk(facts) };
  }

  /** Full check of one mint: facts, verdict, and the friendly explanation. */
  async checkMint(mint: string): Promise<TokenCheck> {
    const { facts, report } = await this.assess(mint);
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

  /** Name, ticker or mint address -> report on the most likely token, plus the alternatives. */
  async check(input: string): Promise<CheckResult> {
    const resolution = await this.resolve(input);
    switch (resolution.kind) {
      case "empty":
        return { kind: "empty" };
      case "not_found":
        return resolution;
      case "mint":
        return { kind: "report", check: await this.checkMint(resolution.mint), query: null, alternatives: [], otherChainCount: 0, notes: [] };
      case "candidates":
        return {
          kind: "report",
          check: await this.checkMint(resolution.top.facts.mint),
          query: resolution.query,
          alternatives: resolution.alternatives,
          otherChainCount: resolution.otherChainCount,
          notes: resolution.notes,
        };
    }
  }
}
