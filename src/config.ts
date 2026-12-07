import { z } from "zod";
import { DEFAULT_AGENT_MODEL, DEFAULT_AGENT_VOICE_MODEL, DEFAULT_EXPLAIN_MODEL, DEFAULT_INTENT_MODEL } from "./llm/client.js";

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

/** The origin of an https URL, or nothing for anything else. For values the host sets, which are not worth failing the start over. */
function httpsOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

const EnvSchema = z.object({
  COINGECKO_API_KEY: z.string().optional(),
  COINGECKO_PLAN: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_INTENT_MODEL: z.string().optional(),
  CLAUDE_EXPLAIN_MODEL: z.string().optional(),
  AGENT_MODEL: z.string().optional(),
  AGENT_VOICE_MODEL: z.string().optional(),
  HELIUS_RPC_URL: z.string().optional(),
  SOLANA_RPC_URL: z.string().optional(),
  JUPITER_API_KEY: z.string().optional(),
  MAX_TRADE_USD: z.string().optional(),
  MAX_SLIPPAGE_BPS: z.string().optional(),
  MAX_PRICE_IMPACT_PCT: z.string().optional(),
  WALLET_PAGES_CSP: z.string().optional(),
  LOG_LEVEL: z.string().optional(),
  PORT: z.string().optional(),
  PUBLIC_BASE_URL: z.string().optional(),
  RENDER_EXTERNAL_URL: z.string().optional(),
  DATA_DIR: z.string().optional(),
  ALEXA_SKILL_ID: z.string().optional(),
  ALEXA_VERIFY_SIGNATURE: z.string().optional(),
  ALEXA_DYNAMIC_ENTITIES: z.string().optional(),
  NODE_ENV: z.string().optional(),
});

export interface AppConfig {
  coingecko: { apiKey: string | undefined; plan: "demo" | "pro" };
  telegram: { botToken: string };
  anthropic: {
    apiKey: string | undefined;
    intentModel: string;
    explainModel: string;
    /** "Ask anything" agent in Telegram. */
    agentModel: string;
    /** The same agent on the Alexa voice path, where speed decides. */
    agentVoiceModel: string;
  };
  http: {
    /** Port for POST /alexa and GET /healthz. */
    port: number;
    /** Public https origin of this server, no trailing slash (e.g. https://gecko-guard.fly.dev). */
    publicBaseUrl: string | undefined;
    /**
     * Where this server's own pictures (web/alexa, at /assets/alexa) are reached from outside:
     * PUBLIC_BASE_URL, else the address Render gives its services (RENDER_EXTERNAL_URL).
     * Unset means the Alexa cards go without those pictures; nothing else depends on it.
     */
    assetBaseUrl: string | undefined;
  };
  alexa: {
    /** amzn1.ask.skill.… When set, requests for any other skill are refused. */
    skillId: string | undefined;
    /** Signature and timestamp checks on POST /alexa. Always true in production. */
    verifySignature: boolean;
    /** Send today's trending tokens to Alexa as dynamic entities at the start of a session. */
    dynamicEntities: boolean;
  };
  /** Folder for the small files the app keeps (Alexa-to-Telegram links, wallet addresses). */
  dataDir: string;
  solana: {
    /**
     * JSON-RPC endpoint for balances and the send fallback. Undefined means the
     * public mainnet endpoint. May contain a provider key, so it is never logged.
     */
    rpcUrl: string | undefined;
  };
  jupiter: {
    /** Optional. Without it Jupiter allows one quote every two seconds. */
    apiKey: string | undefined;
  };
  trading: {
    /** Largest single trade, in US dollars. */
    maxTradeUsd: number;
    /** Largest slippage a swap may be built with, in basis points (100 = 1%). */
    maxSlippageBps: number;
    /** A quote that moves the price by more than this many percent is refused. */
    maxPriceImpactPct: number;
    /** Content-Security-Policy on the wallet pages. On unless a wallet browser needs diagnosing. */
    strictCsp: boolean;
  };
  /** Older name for SOLANA_RPC_URL, still read. */
  heliusRpcUrl: string | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
}

export const DEFAULT_PORT = 3000;
export const DEFAULT_DATA_DIR = "./data";
export const DEFAULT_MAX_TRADE_USD = 50;
export const DEFAULT_MAX_SLIPPAGE_BPS = 300;
export const DEFAULT_MAX_PRICE_IMPACT_PCT = 3;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** A positive number from the environment, inside a range that makes sense for the setting. */
function numberSetting(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a number between ${min} and ${max} (got "${raw}").`);
  }
  return value;
}

function rpcUrlSetting(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The value may hold a provider key, so it is not echoed.
    throw new ConfigError(`${name} must be a full URL such as https://mainnet.helius-rpc.com/?api-key=…`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ConfigError(`${name} must start with https://`);
  return raw;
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

  const portRaw = clean(raw.PORT);
  const port = portRaw === undefined ? DEFAULT_PORT : Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError(`PORT must be a number between 1 and 65535 (got "${portRaw}").`);
  }

  let publicBaseUrl = clean(raw.PUBLIC_BASE_URL);
  if (publicBaseUrl !== undefined) {
    let url: URL;
    try {
      url = new URL(publicBaseUrl);
    } catch {
      throw new ConfigError("PUBLIC_BASE_URL must be a full URL such as https://gecko-guard.fly.dev");
    }
    if (url.protocol !== "https:") throw new ConfigError("PUBLIC_BASE_URL must start with https:// (Alexa only calls HTTPS endpoints).");
    publicBaseUrl = url.origin;
  }
  const assetBaseUrl = publicBaseUrl ?? httpsOrigin(clean(raw.RENDER_EXTERNAL_URL));

  const skillId = clean(raw.ALEXA_SKILL_ID);
  if (skillId !== undefined && !skillId.startsWith("amzn1.ask.skill.")) {
    throw new ConfigError("ALEXA_SKILL_ID should look like amzn1.ask.skill.xxxxxxxx-xxxx-… (copy it from the Alexa developer console).");
  }

  const verifyRaw = (clean(raw.ALEXA_VERIFY_SIGNATURE) ?? "true").toLowerCase();
  if (verifyRaw !== "true" && verifyRaw !== "false") {
    throw new ConfigError(`ALEXA_VERIFY_SIGNATURE must be "true" or "false" (got "${verifyRaw}").`);
  }
  const verifySignature = verifyRaw === "true";
  if (!verifySignature && clean(raw.NODE_ENV)?.toLowerCase() === "production") {
    throw new ConfigError(
      "ALEXA_VERIFY_SIGNATURE=false is only for local tests. In production every Alexa request must be verified; remove the setting.",
    );
  }

  const dynamicRaw = (clean(raw.ALEXA_DYNAMIC_ENTITIES) ?? "true").toLowerCase();
  if (dynamicRaw !== "true" && dynamicRaw !== "false") {
    throw new ConfigError(`ALEXA_DYNAMIC_ENTITIES must be "true" or "false" (got "${dynamicRaw}").`);
  }

  const heliusRpcUrl = rpcUrlSetting("HELIUS_RPC_URL", clean(raw.HELIUS_RPC_URL));
  const rpcUrl = rpcUrlSetting("SOLANA_RPC_URL", clean(raw.SOLANA_RPC_URL)) ?? heliusRpcUrl;

  // Real money moves under these, so a typo is an error, never a silent default.
  const maxTradeUsd = numberSetting("MAX_TRADE_USD", clean(raw.MAX_TRADE_USD), DEFAULT_MAX_TRADE_USD, 0.01, 100_000);
  const maxSlippageBps = numberSetting("MAX_SLIPPAGE_BPS", clean(raw.MAX_SLIPPAGE_BPS), DEFAULT_MAX_SLIPPAGE_BPS, 1, 5_000);
  const maxPriceImpactPct = numberSetting("MAX_PRICE_IMPACT_PCT", clean(raw.MAX_PRICE_IMPACT_PCT), DEFAULT_MAX_PRICE_IMPACT_PCT, 0.01, 50);

  const cspRaw = (clean(raw.WALLET_PAGES_CSP) ?? "true").toLowerCase();
  if (cspRaw !== "true" && cspRaw !== "false") {
    throw new ConfigError(`WALLET_PAGES_CSP must be "true" or "false" (got "${cspRaw}").`);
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
      agentModel: clean(raw.AGENT_MODEL) ?? DEFAULT_AGENT_MODEL,
      agentVoiceModel: clean(raw.AGENT_VOICE_MODEL) ?? DEFAULT_AGENT_VOICE_MODEL,
    },
    http: { port, publicBaseUrl, assetBaseUrl },
    alexa: { skillId, verifySignature, dynamicEntities: dynamicRaw === "true" },
    dataDir: clean(raw.DATA_DIR) ?? DEFAULT_DATA_DIR,
    solana: { rpcUrl },
    jupiter: { apiKey: clean(raw.JUPITER_API_KEY) },
    trading: { maxTradeUsd, maxSlippageBps, maxPriceImpactPct, strictCsp: cspRaw === "true" },
    heliusRpcUrl,
    logLevel,
  };
}

/** Safe-to-log summary: says which secrets are set, never their values. */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    coingeckoPlan: config.coingecko.plan,
    coingeckoKey: config.coingecko.apiKey ? "set" : "MISSING",
    anthropicKey: config.anthropic.apiKey ? "set" : "not set (regex intents + template explanations, no question answering)",
    intentModel: config.anthropic.intentModel,
    explainModel: config.anthropic.explainModel,
    agentModel: config.anthropic.agentModel,
    agentVoiceModel: config.anthropic.agentVoiceModel,
    port: config.http.port,
    alexaEndpoint: config.http.publicBaseUrl ? `${config.http.publicBaseUrl}/alexa` : "PUBLIC_BASE_URL not set",
    alexaSkillId: config.alexa.skillId ? "set" : "not set (requests for any skill are accepted)",
    alexaVerifySignature: config.alexa.verifySignature,
    alexaDynamicEntities: config.alexa.dynamicEntities,
    dataDir: config.dataDir,
    walletPages: config.http.publicBaseUrl ? `${config.http.publicBaseUrl}/w` : "PUBLIC_BASE_URL not set (wallet connect and trading are off; watch-only /wallet <address> still works)",
    solanaRpc: config.solana.rpcUrl ? "custom (set)" : "public mainnet endpoint (rate-limited; set SOLANA_RPC_URL)",
    jupiterKey: config.jupiter.apiKey ? "set" : "not set (one quote every two seconds)",
    maxTradeUsd: config.trading.maxTradeUsd,
    maxSlippageBps: config.trading.maxSlippageBps,
    maxPriceImpactPct: config.trading.maxPriceImpactPct,
    walletPagesCsp: config.trading.strictCsp,
  };
}
