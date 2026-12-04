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
  LOG_LEVEL: z.string().optional(),
  PORT: z.string().optional(),
  PUBLIC_BASE_URL: z.string().optional(),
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
  };
  alexa: {
    /** amzn1.ask.skill.… When set, requests for any other skill are refused. */
    skillId: string | undefined;
    /** Signature and timestamp checks on POST /alexa. Always true in production. */
    verifySignature: boolean;
    /** Send today's trending tokens to Alexa as dynamic entities at the start of a session. */
    dynamicEntities: boolean;
  };
  /** Folder for the small files the app keeps (Alexa-to-Telegram links). */
  dataDir: string;
  /** Not used yet. */
  heliusRpcUrl: string | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
}

export const DEFAULT_PORT = 3000;
export const DEFAULT_DATA_DIR = "./data";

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
    http: { port, publicBaseUrl },
    alexa: { skillId, verifySignature, dynamicEntities: dynamicRaw === "true" },
    dataDir: clean(raw.DATA_DIR) ?? DEFAULT_DATA_DIR,
    heliusRpcUrl: clean(raw.HELIUS_RPC_URL),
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
  };
}
