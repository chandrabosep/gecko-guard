import Anthropic from "@anthropic-ai/sdk";

export const DEFAULT_INTENT_MODEL = "claude-haiku-5-5";
export const DEFAULT_EXPLAIN_MODEL = "claude-sonnet-5-5";
/** The conversational agent in Telegram: answer quality matters more than speed. */
export const DEFAULT_AGENT_MODEL = "claude-opus-5-5";
/** The agent on the voice path, which has to answer inside Alexa's time limit. */
export const DEFAULT_AGENT_VOICE_MODEL = "claude-haiku-5-5";

export interface Llm {
  client: Anthropic;
  intentModel: string;
  explainModel: string;
  agentModel: string;
  agentVoiceModel: string;
}

export interface LlmConfig {
  apiKey?: string | undefined;
  intentModel?: string | undefined;
  explainModel?: string | undefined;
  agentModel?: string | undefined;
  agentVoiceModel?: string | undefined;
}

/**
 * Models that take the server-side refusal fallback (`fallbacks` under the
 * `server-side-fallback-2026-07-01` beta): if a safety classifier declines a
 * request, the API re-runs it on a fallback model inside the same call.
 * Claude Haiku 5.5 has no server-side fallback, so it is not listed.
 */
const SERVER_FALLBACK_MODELS = new Set(["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-5", "claude-fable-5-1", "claude-fable-5-2"]);

export function supportsServerFallback(model: string): boolean {
  return SERVER_FALLBACK_MODELS.has(model);
}

/** Returns null when no key is configured; callers then use the regex/template paths. */
export function createLlm(config: LlmConfig): Llm | null {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) return null;
  return {
    client: new Anthropic({ apiKey }),
    intentModel: config.intentModel?.trim() || DEFAULT_INTENT_MODEL,
    explainModel: config.explainModel?.trim() || DEFAULT_EXPLAIN_MODEL,
    agentModel: config.agentModel?.trim() || DEFAULT_AGENT_MODEL,
    agentVoiceModel: config.agentVoiceModel?.trim() || DEFAULT_AGENT_VOICE_MODEL,
  };
}

/** Short, key-free description of an SDK error for logs. */
export function describeLlmError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "authentication failed (check ANTHROPIC_API_KEY)";
  if (err instanceof Anthropic.PermissionDeniedError) return "permission denied for this model";
  if (err instanceof Anthropic.NotFoundError) return "model not found (check the model id)";
  if (err instanceof Anthropic.RateLimitError) return "rate limited";
  if (err instanceof Anthropic.BadRequestError) return `bad request: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionTimeoutError) return "timed out";
  if (err instanceof Anthropic.APIConnectionError) return "connection error";
  if (err instanceof Anthropic.APIError) return `API error ${err.status ?? "?"}`;
  return err instanceof Error ? err.message : "unknown error";
}
