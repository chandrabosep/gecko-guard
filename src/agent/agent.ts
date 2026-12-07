import Anthropic from "@anthropic-ai/sdk";
import { voiceVerdict } from "../alexa/voice.js";
import { describeLlmError, supportsServerFallback, type Llm } from "../llm/client.js";
import { silentLogger, type Logger } from "../logger.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import { tokenLabel } from "../service.js";
import { checkAnswer, correctionNote, describeCheck } from "./guard.js";
import type { AgentTurn } from "./memory.js";
import { SYSTEM_PROMPT, VOICE_PROMPT } from "./prompt.js";
import { quickRoute } from "./quick.js";
import { verdictsOf, type AgentTools, type CheckedToken, type ToolDisplay, type TrendingRow } from "./tools.js";

/**
 * The conversational agent: Claude with Coingecko tools.
 *
 * One `ask` is one user message. The model decides which tools to call; this
 * loop runs them, hands the results back and repeats until the model answers
 * in text. The loop is written by hand (not the SDK tool runner) because each
 * request has to fit in what is left of a wall-clock budget, which on the
 * voice path is a few seconds, and because the final text goes through a
 * guard that can send it back once for a rewrite.
 *
 * What the model cannot do, by construction: it has no tool that trades or
 * moves money, a verdict reaches it only as the risk engine's output, and an
 * answer whose numbers are not in this turn's tool results is never returned.
 */

export type AgentProfile = "chat" | "voice";

interface ProfileSettings {
  /** Tool calls allowed for one user message. */
  maxToolCalls: number;
  /** Model requests allowed for one user message, guard retry included. */
  maxRequests: number;
  /** Wall-clock budget when the caller gives none. */
  timeoutMs: number;
  /** Thinking shares this budget with the answer, so it is far above the answer's length. */
  maxTokens: number;
  effort: "low" | "medium" | "high";
  /** SDK retries per request. The voice path cannot afford to wait for one. */
  maxRetries: number;
}

export const AGENT_PROFILES: Record<AgentProfile, ProfileSettings> = {
  chat: { maxToolCalls: 6, maxRequests: 6, timeoutMs: 45_000, maxTokens: 8_000, effort: "low", maxRetries: 1 },
  voice: { maxToolCalls: 3, maxRequests: 3, timeoutMs: 6_000, maxTokens: 2_000, effort: "low", maxRetries: 0 },
};

/** Below this much time left, a new model request is not started. */
const MIN_REQUEST_BUDGET_MS = 400;

export interface AskOptions {
  /** The user's message. */
  text: string;
  /** Earlier turns of this conversation, oldest first. Text only. */
  history?: readonly AgentTurn[];
  profile?: AgentProfile;
  /** Wall-clock budget for the whole answer. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Which chat is asking. Only with it can the wallet tools do anything, and
   * they only ever act on this chat. Front-ends set it; the model never does.
   */
  context?: { chatId?: number | undefined } | undefined;
}

export interface AgentUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AgentAnswer {
  text: string;
  /** "fallback": the model's text was refused, failed the guard twice, or never came; `text` is a fixed reply. */
  source: "agent" | "fallback";
  /** Why the fallback was used. */
  fallbackReason?: string;
  /** Tools that returned data this turn, in first-use order. */
  toolsUsed: string[];
  toolCalls: number;
  /** Tokens the risk engine assessed this turn. */
  checked: CheckedToken[];
  /** The trending list `trending_solana` returned this turn, for a visual card. Undefined when that tool did not run. */
  trendingTokens?: TrendingRow[];
  /** How the last list-like tool result of this turn looks on a screen. Undefined when no tool gave one. */
  display?: ToolDisplay;
  /** How many times the guard sent the draft back. */
  guardRetries: number;
  model: string;
  usage: AgentUsage;
  ms: number;
}

export type AgentErrorKind = "timeout" | "aborted" | "api";

/** The agent could not produce any reply. The message is safe to log (no key, no user text). */
export class AgentError extends Error {
  override readonly name = "AgentError";
  constructor(
    message: string,
    readonly kind: AgentErrorKind,
  ) {
    super(message);
  }
}

export interface CryptoAgentDeps {
  llm: Pick<Llm, "client" | "agentModel" | "agentVoiceModel">;
  tools: AgentTools;
  logger?: Logger;
  /** Milliseconds, for budgets and timing. */
  now?: () => number;
}

type Message = Anthropic.Beta.BetaMessage;
type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const FALLBACK = {
  chat: "I couldn't put together an answer I can stand behind for that. Try asking about one token, for example: is BONK safe? Or ask what's trending on Solana.",
  chatChecked: "I couldn't word that reliably, so here is what the check itself says:",
  chatCheckedTail: "Tap a button below for the full report.",
  chatRefused: "That's not something I can help with. I can check a Solana token for you, explain crypto basics, or show what's trending on Solana.",
  voice: "I couldn't get a reliable answer to that. You can ask me about a token, for example: is BONK safe?",
  voiceRefused: "That's not something I can help with. You can ask me about a Solana token, for example: is BONK safe?",
} as const;

function textOf(message: Message): string {
  return message.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

/** The `trending_solana` tool's rows, for a visual card. The tool's own JSON shape is trusted; a malformed result just means no card. */
function parseTrendingTokens(toolContent: string): TrendingRow[] | undefined {
  try {
    const parsed: unknown = JSON.parse(toolContent);
    const tokens = (parsed as { tokens?: unknown }).tokens;
    return Array.isArray(tokens) && tokens.length > 0 ? (tokens as TrendingRow[]) : undefined;
  } catch {
    return undefined;
  }
}

function historyMessages(history: readonly AgentTurn[]): MessageParam[] {
  return history.flatMap((turn): MessageParam[] => [
    { role: "user", content: turn.user },
    { role: "assistant", content: turn.assistant },
  ]);
}

/** Rejects when `signal` aborts or `ms` runs out; otherwise settles with `promise`. */
function within<T>(promise: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      done();
      reject(new AgentError("the answer ran out of time", "timeout"));
    }, Math.max(0, ms));
    const onAbort = () => {
      done();
      reject(new AgentError("the request was cancelled", "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error);
      },
    );
  });
}

export class CryptoAgent {
  private readonly logger: Logger;
  private readonly clock: () => number;
  /** Set once the API has rejected the `fallbacks` parameter, so later requests skip it. */
  private fallbacksUnavailable = false;

  constructor(private readonly deps: CryptoAgentDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.clock = deps.now ?? Date.now;
  }

  modelFor(profile: AgentProfile): string {
    return profile === "voice" ? this.deps.llm.agentVoiceModel : this.deps.llm.agentModel;
  }

  /**
   * Answers one message. Resolves with the model's checked answer or a fixed
   * fallback reply; rejects with AgentError when there is nothing to say
   * (time ran out, the caller aborted, or the API failed).
   */
  async ask(options: AskOptions): Promise<AgentAnswer> {
    const profile = options.profile ?? "chat";
    const settings = AGENT_PROFILES[profile];
    const model = this.modelFor(profile);
    const started = this.clock();
    const deadline = started + (options.timeoutMs ?? settings.timeoutMs);
    const { signal } = options;

    const userText = options.text.trim();
    const messages: MessageParam[] = [...historyMessages(options.history ?? []), { role: "user", content: userText }];
    const toolResults: string[] = [];
    const toolsUsed: string[] = [];
    const checked: CheckedToken[] = [];
    let trendingTokens: TrendingRow[] | undefined;
    let display: ToolDisplay | undefined;
    const usage: AgentUsage = { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let toolCalls = 0;
    let guardRetries = 0;

    const finish = (text: string, source: AgentAnswer["source"], fallbackReason?: string): AgentAnswer => ({
      text,
      source,
      ...(fallbackReason ? { fallbackReason } : {}),
      toolsUsed,
      toolCalls,
      checked,
      ...(trendingTokens ? { trendingTokens } : {}),
      ...(display ? { display } : {}),
      guardRetries,
      model,
      usage,
      ms: this.clock() - started,
    });
    const fallback = (reason: string, refused = false): AgentAnswer => {
      this.logger.warn("agent: using the fallback reply", { profile, reason });
      return finish(fallbackText(profile, checked, refused), "fallback", reason);
    };

    /**
     * Time ran out before the model could word an answer. If the risk engine has
     * already assessed a token this turn, its own verdict is the answer: on the
     * voice path that is the difference between a spoken verdict and "ask me again".
     */
    const outOfTime = (): AgentAnswer => {
      if (checked.length > 0) return fallback("out of time before the model answered; using the risk engine's own verdict");
      throw new AgentError("the answer ran out of time", "timeout");
    };

    // By voice, a question one tool answers in full is spoken from that tool's own summary: no model request.
    // The summary goes through the same check as a model answer. Without one, the model takes the question.
    const quick = profile === "voice" ? quickRoute(userText) : null;
    if (quick) {
      if (signal?.aborted) throw new AgentError("the request was cancelled", "aborted");
      const outcome = await within(this.deps.tools.run(quick.tool, quick.input, { chatId: options.context?.chatId, userText }), deadline - this.clock(), signal);
      if (!outcome.isError && outcome.summary && checkAnswer({ answer: outcome.summary, toolResults: [outcome.content], userText, verdicts: verdictsOf(outcome.checked) }).ok) {
        toolsUsed.push(quick.tool);
        toolCalls = 1;
        display = outcome.display;
        this.logger.debug("agent: answered from the tool's own summary", { tool: quick.tool });
        return finish(outcome.summary, "agent");
      }
    }

    for (let request = 0; request < settings.maxRequests; request++) {
      if (signal?.aborted) throw new AgentError("the request was cancelled", "aborted");
      const remaining = deadline - this.clock();
      if (remaining < MIN_REQUEST_BUDGET_MS) return outOfTime();

      let response: Message;
      try {
        response = await this.create(profile, model, messages, remaining, signal);
      } catch (err) {
        if (err instanceof AgentError && err.kind === "timeout") return outOfTime();
        throw err;
      }
      usage.requests++;
      usage.inputTokens += response.usage.input_tokens;
      usage.outputTokens += response.usage.output_tokens;
      usage.cacheReadTokens += response.usage.cache_read_input_tokens ?? 0;
      usage.cacheWriteTokens += response.usage.cache_creation_input_tokens ?? 0;

      // A classifier or the model declined. Never run tools from a refused turn.
      if (response.stop_reason === "refusal") return fallback("the model declined the request", true);

      const calls = response.content.filter((block): block is ToolUse => block.type === "tool_use");
      if (response.stop_reason === "tool_use" && calls.length > 0) {
        // Thinking and tool_use blocks go back exactly as they came.
        messages.push({ role: "assistant", content: response.content });
        const allowed = Math.max(0, settings.maxToolCalls - toolCalls);
        toolCalls += Math.min(allowed, calls.length);
        const results = await within(
          Promise.all(
            calls.map(async (call, index): Promise<ToolResult> => {
              if (index >= allowed) {
                return {
                  type: "tool_result",
                  tool_use_id: call.id,
                  is_error: true,
                  content: "Tool-call limit for this message reached. Answer now with the data you already have, and say what you could not look up.",
                };
              }
              const outcome = await this.deps.tools.run(call.name, call.input, { chatId: options.context?.chatId, userText });
              if (!outcome.isError) {
                toolResults.push(outcome.content);
                if (!toolsUsed.includes(call.name)) toolsUsed.push(call.name);
                for (const token of outcome.checked) {
                  if (!checked.some((c) => c.assessed.facts.mint === token.assessed.facts.mint)) checked.push(token);
                }
                if (call.name === "trending_solana") trendingTokens = parseTrendingTokens(outcome.content);
                if (outcome.display) display = outcome.display;
              }
              return { type: "tool_result", tool_use_id: call.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) };
            }),
          ),
          deadline - this.clock(),
          signal,
        );
        // All results of one assistant turn go back in a single user message.
        messages.push({ role: "user", content: results });
        continue;
      }

      const draft = textOf(response);
      if (draft === "") return fallback(response.stop_reason === "max_tokens" ? "the reply was cut off before any text" : "the model returned no text");
      if (response.stop_reason === "max_tokens") return fallback("the reply was cut off");

      const check = checkAnswer({ answer: draft, toolResults, userText, verdicts: verdictsOf(checked) });
      if (check.ok) return finish(draft, "agent");

      const problem = describeCheck(check);
      const canRetry = guardRetries === 0 && request + 1 < settings.maxRequests && deadline - this.clock() >= MIN_REQUEST_BUDGET_MS * 3;
      if (!canRetry) return fallback(`the answer failed the check: ${problem}`);
      guardRetries++;
      this.logger.warn("agent: draft failed the check, asking for a rewrite", { profile, problem });
      messages.push({ role: "assistant", content: response.content });
      messages.push({ role: "user", content: correctionNote(check) });
    }

    return fallback("too many steps without a final answer");
  }

  private async create(profile: AgentProfile, model: string, messages: MessageParam[], remainingMs: number, signal: AbortSignal | undefined): Promise<Message> {
    const settings = AGENT_PROFILES[profile];
    const base: CreateParams = {
      model,
      max_tokens: settings.maxTokens,
      // Thinking is left at the model's default (adaptive) and effort is the lever, on the voice path too:
      // with thinking switched off the fast model was no quicker in live runs and stopped keeping to the
      // 40-word limit.
      output_config: { effort: settings.effort },
      // Tools render before system, so one breakpoint on the last system block caches both.
      system:
        profile === "voice"
          ? [
              { type: "text", text: SYSTEM_PROMPT },
              { type: "text", text: VOICE_PROMPT, cache_control: { type: "ephemeral" } },
            ]
          : [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: this.deps.tools.definitions,
      messages,
    };
    const requestOptions = { timeout: Math.max(1, Math.floor(remainingMs)), maxRetries: settings.maxRetries, ...(signal ? { signal } : {}) };
    const { messages: api } = this.deps.llm.client.beta;

    try {
      if (supportsServerFallback(model) && !this.fallbacksUnavailable) {
        try {
          // Server-side refusal fallback (beta): if a safety classifier declines the request,
          // the API re-runs it on the model Anthropic recommends for that category, in the same call.
          return await api.create({ ...base, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }, requestOptions);
        } catch (err) {
          if (!(err instanceof Anthropic.BadRequestError)) throw err;
          // The beta parameter itself may be what was rejected: try once without it.
          const response = await api.create(base, requestOptions);
          this.fallbacksUnavailable = true;
          this.logger.warn("agent: the API rejected the fallbacks parameter, continuing without it");
          return response;
        }
      }
      return await api.create(base, requestOptions);
    } catch (err) {
      if (err instanceof Anthropic.APIUserAbortError) throw new AgentError("the request was cancelled", "aborted");
      if (err instanceof Anthropic.APIConnectionTimeoutError) throw new AgentError("Claude did not answer in time", "timeout");
      throw new AgentError(`Claude request failed: ${describeLlmError(err)}`, "api");
    }
  }
}

/** The fixed reply used when the model's own text cannot be shown. Built only from risk-engine output. */
export function fallbackText(profile: AgentProfile, checked: readonly CheckedToken[], refused = false): string {
  if (profile === "voice") {
    if (refused) return FALLBACK.voiceRefused;
    const [first] = checked;
    return first ? voiceVerdict({ assessed: first.assessed, query: first.query, sameNameCount: first.sameNameCount }) : FALLBACK.voice;
  }
  if (refused) return FALLBACK.chatRefused;
  if (checked.length === 0) return FALLBACK.chat;
  const lines = checked.slice(0, 4).map(({ assessed }) => {
    const display = VERDICT_DISPLAY[assessed.report.verdict];
    return `${display.emoji} ${tokenLabel(assessed.facts)}: ${display.label}. ${assessed.report.headline}`;
  });
  return [FALLBACK.chatChecked, ...lines, FALLBACK.chatCheckedTail].join("\n");
}

export interface CreateAgentOptions {
  llm: Llm | null;
  tools: AgentTools;
  logger?: Logger;
}

/** Returns null without an Anthropic key; the front-ends then keep to token checks. */
export function createAgent(options: CreateAgentOptions): CryptoAgent | null {
  if (!options.llm) return null;
  return new CryptoAgent({ llm: options.llm, tools: options.tools, ...(options.logger ? { logger: options.logger } : {}) });
}
