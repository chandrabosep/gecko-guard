import { z } from "zod";
import { DEFAULT_EXPLAIN_MODEL, DEFAULT_INTENT_MODEL } from "./llm/client.js";

/**
 * Environment configuration. Secrets are read here and passed on as values;
 * they are never logged, and `describeConfig` only reports whether each is set.
 */

/** Empty strings and the placeholders from .env.example count as "not set". */
function clean(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (/^(your[-_]|changeme|replace[-_ ]?me|xxx+$|<.*>$)/i.test(v)) return undefined;
  return v;
}

const EnvSchema = z.object({
  COINGECKO_API_KEY: z.string().optional(),
  COINGECKO_PLAN: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_INTENT_MODEL: z.string().optional(),
  CLAUDE_EXPLAIN_MODEL: z.string().optional(),
  HELIUS_RPC_URL: z.string().optional(),
  LOG_LEVEL: z.string().optional(),
});

export interface AppConfig {
  coingecko: { apiKey: string | undefined; plan: "demo" | "pro" };
  telegram: { botToken: string };
  anthropic: { apiKey: string | undefined; intentModel: string; explainModel: string };
  /** Not used in Phase 1. */
  heliusRpcUrl: string | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const raw = EnvSchema.parse(env);

  const planRaw = (clean(raw.COINGECKO_PLAN) ?? "demo").toLowerCase();
  if (planRaw !== "demo" && planRaw !== "pro") {
    throw new ConfigError(`COINGECKO_PLAN must be "demo" or "pro" (got "${planRaw}").`);
  }

  const botToken = clean(raw.TELEGRAM_BOT_TOKEN);
  if (!botToken) {
    throw new ConfigError("TELEGRAM_BOT_TOKEN is missing. Create a bot with @BotFather and put the token in .env.");
  }

  const logLevelRaw = (clean(raw.LOG_LEVEL) ?? "info").toLowerCase();
  const logLevel = (["debug", "info", "warn", "error"] as const).find((l) => l === logLevelRaw) ?? "info";

  return {
    coingecko: { apiKey: clean(raw.COINGECKO_API_KEY), plan: planRaw },
    telegram: { botToken },
    anthropic: {
      apiKey: clean(raw.ANTHROPIC_API_KEY),
      intentModel: clean(raw.CLAUDE_INTENT_MODEL) ?? DEFAULT_INTENT_MODEL,
      explainModel: clean(raw.CLAUDE_EXPLAIN_MODEL) ?? DEFAULT_EXPLAIN_MODEL,
    },
    heliusRpcUrl: clean(raw.HELIUS_RPC_URL),
    logLevel,
  };
}

/** Safe-to-log summary: says which secrets are set, never their values. */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    coingeckoPlan: config.coingecko.plan,
    coingeckoKey: config.coingecko.apiKey ? "set" : "MISSING",
    anthropicKey: config.anthropic.apiKey ? "set" : "not set (regex intents + template explanations)",
    intentModel: config.anthropic.intentModel,
    explainModel: config.anthropic.explainModel,
  };
}
