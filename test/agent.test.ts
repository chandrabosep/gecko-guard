import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { AGENT_PROFILES, AgentError, createAgent, CryptoAgent, fallbackText } from "../src/agent/agent.js";
import { ConversationMemory, RateLimiter } from "../src/agent/memory.js";
import { SYSTEM_PROMPT, VOICE_PROMPT } from "../src/agent/prompt.js";
import { createAgentTools, TOOL_DEFINITIONS, TOOL_NAMES, type AgentTools, type ToolOutcome } from "../src/agent/tools.js";
import { quickRoute } from "../src/agent/quick.js";
import type { Llm } from "../src/llm/client.js";
import { assessRisk } from "../src/risk/engine.js";
import { GeckoGuard } from "../src/service.js";
import { healthyFacts } from "./helpers/facts.js";
import { createReplayStack, MINTS } from "./helpers/replay.js";

/**
 * The agent loop with a stand-in for the Anthropic client: each test scripts
 * the model's replies (tool calls, then text) and checks what the loop did
 * with them. No network, no key.
 */

type Params = Record<string, any>;
type Options = Record<string, any>;
type Reply = Record<string, unknown> | ((params: Params, options: Options) => Record<string, unknown> | Promise<Record<string, unknown>>);

const USAGE = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 };

let nextId = 0;
const toolUse = (name: string, input: unknown) => ({ type: "tool_use", id: `toolu_${++nextId}`, name, input });
/** A turn that asks for tools. The empty thinking block is what current models return first. */
const callsTools = (...calls: Array<ReturnType<typeof toolUse>>) => ({
  stop_reason: "tool_use",
  content: [{ type: "thinking", thinking: "", signature: "sig" }, ...calls],
  usage: USAGE,
});
const says = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text }], usage: USAGE });

/** Scripted model: returns the replies in order and records every request. */
function fakeLlm(replies: Reply[], models: { agentModel?: string; agentVoiceModel?: string } = {}) {
  const requests: Array<{ params: Params; options: Options }> = [];
  const create = vi.fn(async (params: Params, options: Options) => {
    // The loop reuses and extends one messages array; keep what was sent at this moment.
    requests.push({ params: { ...params, messages: structuredClone(params["messages"]) }, options });
    const reply = replies[requests.length - 1];
    if (!reply) throw new Error(`the model was called ${requests.length} times, more than scripted`);
    return typeof reply === "function" ? reply(params, options) : reply;
  });
  const llm = {
    client: { beta: { messages: { create } } },
    agentModel: models.agentModel ?? "claude-opus-5-5",
    agentVoiceModel: models.agentVoiceModel ?? "claude-haiku-5-5",
  } as unknown as Llm;
  return { llm, requests, create };
}

const CHECKED = (() => {
  const facts = healthyFacts({ name: "Bonk", symbol: "BONK", liquidityUsd: 2_500_000, holderCount: 42_000 });
  return { query: "bonk", assessed: { facts, report: assessRisk(facts) }, sameNameCount: 1 };
})();

/** Tools that return canned results and remember how they were called. */
function fakeTools(results: Record<string, ToolOutcome | ((input: any) => ToolOutcome | Promise<ToolOutcome>)> = {}) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const tools: AgentTools = {
    definitions: TOOL_DEFINITIONS,
    run: async (name, input) => {
      calls.push({ name, input });
      const result = results[name];
      if (!result) return { content: JSON.stringify({ error: `no canned result for ${name}` }), isError: true, checked: [] };
      return typeof result === "function" ? result(input) : result;
    },
  };
  return { tools, calls };
}

const bonkResult: ToolOutcome = {
  content: JSON.stringify({ found: true, token: "Bonk (BONK)", verdict: "green", verdict_label: "🟢 Looks okay", facts: { liquidity: "$2.5M", holders: "42,000", price: "$1.25" } }),
  isError: false,
  checked: [CHECKED],
};
const trendingResult: ToolOutcome = {
  content: JSON.stringify({ tokens: [{ rank: 1, token: "BB84", change_24h: "-23%", volume_24h: "$47.2K" }] }),
  isError: false,
  checked: [],
};

describe("agent loop", () => {
  it("answers a general question in one request, with no tools", async () => {
    const { llm, requests } = fakeLlm([says("A rug pull is when a token's creators take the money and disappear.")]);
    const { tools, calls } = fakeTools();
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "what is a rug pull" });

    expect(answer).toMatchObject({ source: "agent", toolsUsed: [], toolCalls: 0, checked: [], guardRetries: 0, model: "claude-opus-5-5" });
    expect(answer.text).toContain("rug pull");
    expect(calls).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(answer.usage).toEqual({ requests: 1, inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 });
  });

  it("runs the tool the model asks for, returns the result to it, and gives back its final text", async () => {
    const call = toolUse(TOOL_NAMES.check, { query: "bonk" });
    const { llm, requests } = fakeLlm([callsTools(call), says("🟢 Bonk looks okay: about $2.5M is available to trade and 42,000 wallets hold it. Not financial advice.")]);
    const { tools, calls } = fakeTools({ [TOOL_NAMES.check]: bonkResult });
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "is bonk safe" });

    expect(calls).toEqual([{ name: "check_token", input: { query: "bonk" } }]);
    expect(answer.source).toBe("agent");
    expect(answer.toolsUsed).toEqual(["check_token"]);
    expect(answer.toolCalls).toBe(1);
    expect(answer.checked.map((c) => c.assessed.facts.symbol)).toEqual(["BONK"]);
    expect(answer.usage.requests).toBe(2);

    // Second request: the assistant turn goes back untouched (thinking block included), then the tool result.
    const second = requests[1]!.params["messages"] as Array<{ role: string; content: any }>;
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(second[1]!.content).toEqual([{ type: "thinking", thinking: "", signature: "sig" }, call]);
    expect(second[2]!.content).toEqual([{ type: "tool_result", tool_use_id: call.id, content: bonkResult.content }]);
  });

  it("runs parallel tool calls and returns all results in one user message", async () => {
    const a = toolUse(TOOL_NAMES.check, { query: "bonk" });
    const b = toolUse(TOOL_NAMES.trending, { limit: 5 });
    const { llm, requests } = fakeLlm([callsTools(a, b), says("Bonk is rated 🟢. BB84 is trending, down 23%.")]);
    const { tools } = fakeTools({ [TOOL_NAMES.check]: bonkResult, [TOOL_NAMES.trending]: trendingResult });
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "is bonk safe and what's trending" });

    expect(answer.toolsUsed).toEqual(["check_token", "trending_solana"]);
    expect(answer.trendingTokens).toEqual([{ rank: 1, token: "BB84", change_24h: "-23%", volume_24h: "$47.2K" }]);
    const results = (requests[1]!.params["messages"] as Array<{ content: any }>)[2]!.content as Array<{ tool_use_id: string }>;
    expect(results.map((r) => r.tool_use_id)).toEqual([a.id, b.id]);
  });

  it("leaves trendingTokens undefined when trending_solana did not run", async () => {
    const { llm } = fakeLlm([says("A rug pull is when a token's creators take the money and disappear.")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "what is a rug pull" });
    expect(answer.trendingTokens).toBeUndefined();
  });

  it("leaves trendingTokens undefined when the trending list came back empty", async () => {
    const call = toolUse(TOOL_NAMES.trending, { limit: 5 });
    const { llm } = fakeLlm([callsTools(call), says("The trending list is empty right now.")]);
    const { tools } = fakeTools({ [TOOL_NAMES.trending]: { content: JSON.stringify({ tokens: [] }), isError: false, checked: [] } });
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "what's trending" });
    expect(answer.trendingTokens).toBeUndefined();
  });

  it("sends the request the current models accept: effort, cached system prompt, strict tools, no forced tool choice", async () => {
    const { llm, requests } = fakeLlm([says("Hello.")]);
    await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "hi" });
    const { params, options } = requests[0]!;

    expect(params["model"]).toBe("claude-opus-5-5");
    expect(params["output_config"]).toEqual({ effort: "low" });
    expect(params["max_tokens"]).toBe(AGENT_PROFILES.chat.maxTokens);
    expect(params["system"]).toEqual([{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }]);
    expect(params["tools"]).toBe(TOOL_DEFINITIONS);
    // Opus 5.5 takes the server-side refusal fallback.
    expect(params["betas"]).toEqual(["server-side-fallback-2026-07-01"]);
    expect(params["fallbacks"]).toBe("default");
    // Rejected by current models, or deliberately left to their defaults.
    for (const banned of ["temperature", "top_p", "top_k", "tool_choice", "thinking"]) expect(params).not.toHaveProperty(banned);
    expect(options["maxRetries"]).toBe(1);
    expect(options["timeout"]).toBeGreaterThan(0);
    expect(options["timeout"]).toBeLessThanOrEqual(AGENT_PROFILES.chat.timeoutMs);
  });

  it("the system prompt is a fixed string, so the prefix can be cached", () => {
    for (const prompt of [SYSTEM_PROMPT, VOICE_PROMPT]) {
      expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(prompt).not.toContain("${");
    }
    expect(SYSTEM_PROMPT).toContain("check_token");
    expect(SYSTEM_PROMPT).toContain("not financial advice");
    expect(VOICE_PROMPT).toContain("40 words");
  });

  it("every tool is strict, with all properties required and no numeric limits in its schema", () => {
    expect(TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "check_token",
      "compare_tokens",
      "search_tokens",
      "trending_solana",
      "token_price_history",
      "solana_top_movers",
      "solana_category_top",
      "token_top_winners",
      "token_whale_activity",
      "new_solana_tokens",
      "token_news",
      "market_mood",
      "wallet_portfolio",
      "wallet_recent_activity",
      "prepare_trade",
    ]);
    for (const tool of TOOL_DEFINITIONS) {
      const schema = tool.input_schema as unknown as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
      expect(tool.strict, tool.name).toBe(true);
      expect(schema.additionalProperties, tool.name).toBe(false);
      expect([...schema.required].sort(), tool.name).toEqual(Object.keys(schema.properties).sort());
      expect(JSON.stringify(schema), tool.name).not.toMatch(/"(minimum|maximum|minLength|maxLength|minItems|maxItems)"/);
      expect((tool.description ?? "").length, tool.name).toBeGreaterThan(80);
    }
    // No tool executes, signs or moves anything. The one tool about trading only prepares a card (test/agentWallet.test.ts).
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    expect(names.join(" ")).not.toMatch(/buy|sell|swap|execute|send|transfer|sign|submit|approve/);
    expect(names.filter((name) => /trade/.test(name))).toEqual(["prepare_trade"]);
  });

  describe("voice shortcut", () => {
    const SUMMARY = "More buying than selling. In the last 24 hours, Jupiter (JUP) had 12 buys of $10K or more, worth $235.4K in total, and 11 sells worth $225.4K. This shows what happened, not where the price goes next.";
    const whales: ToolOutcome = {
      content: JSON.stringify({ token: "Jupiter (JUP)", covers: "every trade of $10K or more in the last 24 hours", big_buys: "12, worth $235.4K in total", big_sells: "11, worth $225.4K in total" }),
      isError: false,
      checked: [],
      display: { title: "Big trades of Jupiter (JUP)", rows: [] },
      summary: SUMMARY,
    };

    it("by voice, a whale question is answered from the tool's own summary, with no model request", async () => {
      const { llm, create } = fakeLlm([]);
      const { tools, calls } = fakeTools({ [TOOL_NAMES.bigTrades]: whales });
      const answer = await new CryptoAgent({ llm, tools }).ask({ text: "Are whales buying or selling JUP?", profile: "voice", timeoutMs: 5_000 });

      expect(create).not.toHaveBeenCalled();
      expect(calls).toEqual([{ name: TOOL_NAMES.bigTrades, input: { query: "jup", min_usd: 0 } }]);
      expect(answer).toMatchObject({ text: SUMMARY, source: "agent", toolsUsed: [TOOL_NAMES.bigTrades], toolCalls: 1, display: whales.display });
      expect(answer.usage.requests).toBe(0);
    });

    it("in chat the model still answers", async () => {
      const { llm, create } = fakeLlm([callsTools(toolUse(TOOL_NAMES.bigTrades, { query: "JUP", min_usd: 0 })), says("Whales bought more Jupiter than they sold.")]);
      const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.bigTrades]: whales }).tools }).ask({ text: "are whales buying or selling JUP?" });
      expect(create).toHaveBeenCalledTimes(2);
      expect(answer.text).toBe("Whales bought more Jupiter than they sold.");
    });

    it("without a summary (the token was not found) the model takes the question", async () => {
      const notFound: ToolOutcome = { content: JSON.stringify({ found: false, message: "No Solana token called zzz was found." }), isError: false, checked: [] };
      const { llm, create } = fakeLlm([says("I could not find a Solana token called zzz.")]);
      const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.bigTrades]: notFound }).tools }).ask({ text: "are whales buying zzz", profile: "voice", timeoutMs: 5_000 });
      expect(create).toHaveBeenCalledTimes(1);
      expect(answer.text).toBe("I could not find a Solana token called zzz.");
    });

    it("a summary with a number the data does not have is not spoken", async () => {
      const wrong: ToolOutcome = { ...whales, summary: SUMMARY.replace("$235.4K", "$999.9K") };
      const { llm, create } = fakeLlm([says("Whales bought more Jupiter than they sold.")]);
      const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.bigTrades]: wrong }).tools }).ask({ text: "are whales buying jup", profile: "voice", timeoutMs: 5_000 });
      expect(create).toHaveBeenCalledTimes(1);
      expect(answer.text).toBe("Whales bought more Jupiter than they sold.");
    });

    it("a slow lookup ends as a timeout, so Alexa can offer the answer a moment later", async () => {
      const { llm } = fakeLlm([]);
      const { tools } = fakeTools({ [TOOL_NAMES.bigTrades]: () => new Promise<ToolOutcome>(() => undefined) });
      const failure = await new CryptoAgent({ llm, tools }).ask({ text: "are whales buying jup", profile: "voice", timeoutMs: 30 }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(AgentError);
      expect((failure as AgentError).kind).toBe("timeout");
    });

    it("routes only a question that names a token", () => {
      const whaleCall = (query: string) => ({ tool: TOOL_NAMES.bigTrades, input: { query, min_usd: 0 } });
      expect(quickRoute("are whales buying or selling pengu")).toEqual(whaleCall("pengu"));
      expect(quickRoute("Are whales buying Jupiter?")).toEqual(whaleCall("jupiter"));
      expect(quickRoute("are whales selling the bonk token right now")).toEqual(whaleCall("bonk"));
      expect(quickRoute("is smart money buying pudgy penguins today")).toEqual(whaleCall("pudgy penguins"));
      expect(quickRoute("what are the whales doing with wif")).toEqual(whaleCall("wif"));
      // Points at an earlier turn, or at no token: the model has the conversation, the shortcut does not.
      for (const question of ["are whales buying it", "are whales buying right now", "are whales selling my bonk", "are whales buying", "are whales bad for a token", "is bonk safe", "who made the most on wif", "what is a whale"]) {
        expect(quickRoute(question), question).toBeNull();
      }
    });
  });

  it("the voice profile uses the fast model, a short budget, the spoken-answer rules and no fallbacks parameter", async () => {
    const { llm, requests } = fakeLlm([says("Bonk looks low risk.")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "is bonk safe", profile: "voice", timeoutMs: 5_000 });
    const { params, options } = requests[0]!;

    expect(answer.model).toBe("claude-haiku-5-5");
    expect(params["model"]).toBe("claude-haiku-5-5");
    expect(params["system"]).toEqual([
      { type: "text", text: SYSTEM_PROMPT },
      { type: "text", text: VOICE_PROMPT, cache_control: { type: "ephemeral" } },
    ]);
    expect(params["max_tokens"]).toBeLessThanOrEqual(2_000);
    // Claude Haiku 5.5 has no server-side fallback.
    expect(params).not.toHaveProperty("fallbacks");
    expect(params).not.toHaveProperty("betas");
    expect(options["maxRetries"]).toBe(0);
    expect(options["timeout"]).toBeLessThanOrEqual(5_000);
  });

  it("passes earlier turns as plain text, oldest first, before the new message", async () => {
    const { llm, requests } = fakeLlm([says("WIF is a different token.")]);
    await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "and wif?", history: [{ user: "is bonk safe", assistant: "(Gecko Guard sent its verdict card for Bonk.)" }] });
    expect(requests[0]!.params["messages"]).toEqual([
      { role: "user", content: "is bonk safe" },
      { role: "assistant", content: "(Gecko Guard sent its verdict card for Bonk.)" },
      { role: "user", content: "and wif?" },
    ]);
  });

  it("a failed tool goes back to the model as an error result, and is not counted as data", async () => {
    const call = toolUse(TOOL_NAMES.trending, { limit: 5 });
    const { llm, requests } = fakeLlm([callsTools(call), says("I couldn't load the trending list just now. Please try again in a minute.")]);
    const { tools } = fakeTools({ [TOOL_NAMES.trending]: { content: JSON.stringify({ error: "The data source is rate limited right now." }), isError: true, checked: [] } });
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "what's trending" });

    expect(answer.source).toBe("agent");
    expect(answer.toolsUsed).toEqual([]);
    const result = (requests[1]!.params["messages"] as Array<{ content: any }>)[2]!.content[0];
    expect(result).toMatchObject({ type: "tool_result", is_error: true });
  });
});

describe("tool-call cap", () => {
  it("runs at most six tool calls for one message and tells the model the limit was reached", async () => {
    const first = [1, 2, 3, 4].map((n) => toolUse(TOOL_NAMES.check, { query: `t${n}` }));
    const second = [5, 6, 7, 8].map((n) => toolUse(TOOL_NAMES.check, { query: `t${n}` }));
    const { llm, requests } = fakeLlm([callsTools(...first), callsTools(...second), says("Here is what I could check.")]);
    const { tools, calls } = fakeTools({ [TOOL_NAMES.check]: { content: "{}", isError: false, checked: [] } });
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "check eight tokens" });

    expect(AGENT_PROFILES.chat.maxToolCalls).toBe(6);
    expect(calls).toHaveLength(6);
    expect(answer.toolCalls).toBe(6);
    const results = (requests[2]!.params["messages"] as Array<{ content: any }>)[4]!.content as Array<{ is_error?: boolean; content: string }>;
    expect(results.map((r) => r.is_error === true)).toEqual([false, false, true, true]);
    expect(results[3]!.content).toContain("Tool-call limit");
    expect(answer.source).toBe("agent");
  });

  it("stops after the allowed number of requests when the model never answers", async () => {
    const loop = Array.from({ length: AGENT_PROFILES.chat.maxRequests }, () => callsTools(toolUse(TOOL_NAMES.trending, { limit: 5 })));
    const { llm, requests } = fakeLlm(loop);
    const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.trending]: trendingResult }).tools }).ask({ text: "loop forever" });
    expect(requests).toHaveLength(AGENT_PROFILES.chat.maxRequests);
    expect(answer.source).toBe("fallback");
    expect(answer.fallbackReason).toContain("too many steps");
  });
});

describe("answer guard in the loop", () => {
  it("sends a draft with an invented number back once, and returns the corrected answer", async () => {
    const call = toolUse(TOOL_NAMES.check, { query: "bonk" });
    const { llm, requests } = fakeLlm([
      callsTools(call),
      says("Bonk has $9.9M of liquidity and 42,000 holders."),
      says("Bonk has about $2.5M of liquidity and 42,000 holders."),
    ]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.check]: bonkResult }).tools }).ask({ text: "how much liquidity does bonk have" });

    expect(answer).toMatchObject({ source: "agent", guardRetries: 1, text: "Bonk has about $2.5M of liquidity and 42,000 holders." });
    const third = requests[2]!.params["messages"] as Array<{ role: string; content: any }>;
    // History only grows: the rejected draft stays, followed by the note.
    expect(third.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(third[4]!.content).toContain("$9.9M");
    expect(third[4]!.content).toContain("Automatic check");
  });

  it("falls back to the engine's own summary when the rewrite still invents a number", async () => {
    const { llm, requests } = fakeLlm([
      callsTools(toolUse(TOOL_NAMES.check, { query: "bonk" })),
      says("Bonk has $9.9M of liquidity."),
      says("Bonk has $8.8M of liquidity."),
    ]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.check]: bonkResult }).tools }).ask({ text: "is bonk safe" });

    expect(requests).toHaveLength(3);
    expect(answer.source).toBe("fallback");
    expect(answer.guardRetries).toBe(1);
    expect(answer.fallbackReason).toContain("$8.8M");
    expect(answer.text).not.toContain("$8.8M");
    expect(answer.text).not.toContain("$9.9M");
    expect(answer.text).toContain(`🟢 Bonk: Looks okay. ${CHECKED.assessed.report.headline}`);
    // The buttons to the full report still work from a fallback.
    expect(answer.checked).toHaveLength(1);
  });

  it("a number with no tool call at all is never shown", async () => {
    const { llm } = fakeLlm([says("BONK is at $0.00002 right now."), says("BONK is around $0.00003.")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "bonk price" });
    expect(answer.source).toBe("fallback");
    expect(answer.text).not.toMatch(/\$0\.0000/);
    expect(answer.text).toContain("is BONK safe?");
  });

  it("a verdict the engine did not report is rejected", async () => {
    const { llm } = fakeLlm([says("🟢 WIF looks okay to me."), says("I haven't checked WIF yet. Ask me: is WIF safe?")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "wif?" });
    expect(answer).toMatchObject({ source: "agent", guardRetries: 1 });
    expect(answer.text).not.toContain("🟢");
  });

  it("advice is rejected", async () => {
    const { llm } = fakeLlm([says("You should buy it now."), says("Buy now, it is guaranteed.")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "should i buy bonk" });
    expect(answer.source).toBe("fallback");
    expect(answer.text.toLowerCase()).not.toContain("guaranteed");
  });

  it("numbers from the user's own message may be repeated", async () => {
    const { llm } = fakeLlm([says("I can't tell you what to do with your $500, but I can check a token for you.")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "i have $500, what now" });
    expect(answer).toMatchObject({ source: "agent", guardRetries: 0 });
  });

  it("the voice fallback is the spoken verdict from the engine", async () => {
    const { llm } = fakeLlm([callsTools(toolUse(TOOL_NAMES.check, { query: "bonk" })), says("Bonk has 9 million dollars of liquidity.")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.check]: bonkResult }).tools }).ask({ text: "is bonk safe", profile: "voice", timeoutMs: 800 });
    // Not enough time left for a rewrite: straight to the fallback.
    expect(answer.source).toBe("fallback");
    expect(answer.text).toContain("Bonk looks low risk.");
  });
});

describe("refusals, failures and time", () => {
  it("a refusal becomes a fixed reply, and tools from that turn are never run", async () => {
    const { llm } = fakeLlm([{ stop_reason: "refusal", content: [toolUse(TOOL_NAMES.check, { query: "x" })], usage: USAGE }]);
    const { tools, calls } = fakeTools({ [TOOL_NAMES.check]: bonkResult });
    const answer = await new CryptoAgent({ llm, tools }).ask({ text: "something the classifier declines" });
    expect(answer.source).toBe("fallback");
    expect(answer.text).toContain("not something I can help with");
    expect(calls).toEqual([]);
  });

  it("a reply cut off at max_tokens is not shown", async () => {
    const { llm } = fakeLlm([says("A rug pull is when", "max_tokens")]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "what is a rug pull" });
    expect(answer.source).toBe("fallback");
  });

  it("an empty reply is not shown", async () => {
    const { llm } = fakeLlm([{ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "", signature: "s" }], usage: USAGE }]);
    const answer = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "hello" });
    expect(answer.source).toBe("fallback");
  });

  it("an API failure rejects with a key-free AgentError", async () => {
    const { llm } = fakeLlm([
      () => {
        throw new Anthropic.RateLimitError(429, undefined, "rate limited", new Headers());
      },
    ]);
    const failure = await new CryptoAgent({ llm, tools: fakeTools().tools }).ask({ text: "hi" }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(AgentError);
    expect((failure as AgentError).kind).toBe("api");
    expect((failure as AgentError).message).toContain("rate limited");
  });

  it("if the API rejects the fallbacks parameter, it retries without it and stops sending it", async () => {
    const { llm, requests } = fakeLlm([
      () => {
        throw new Anthropic.BadRequestError(400, undefined, "fallbacks: unknown parameter", new Headers());
      },
      says("Hello."),
      says("Hello again."),
    ]);
    const agent = new CryptoAgent({ llm, tools: fakeTools().tools });
    await expect(agent.ask({ text: "hi" })).resolves.toMatchObject({ source: "agent", text: "Hello." });
    await expect(agent.ask({ text: "hi again" })).resolves.toMatchObject({ text: "Hello again." });
    expect(requests.map((r) => "fallbacks" in r.params)).toEqual([true, false, false]);
  });

  it("gives up with a timeout when the budget is spent before the model can be asked again", async () => {
    let now = 0;
    const { llm } = fakeLlm([callsTools(toolUse(TOOL_NAMES.trending, { limit: 5 })), says("never reached")]);
    const { tools } = fakeTools({
      [TOOL_NAMES.trending]: () => {
        now += 5_000; // the tool used up the budget
        return trendingResult;
      },
    });
    const failure = await new CryptoAgent({ llm, tools, now: () => now }).ask({ text: "what's trending", timeoutMs: 3_000 }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(AgentError);
    expect((failure as AgentError).kind).toBe("timeout");
  });

  it("when time runs out after a token was checked, the engine's own verdict is the answer", async () => {
    const timedOut = () => {
      throw new Anthropic.APIConnectionTimeoutError({ message: "Request timed out." });
    };
    for (const [profile, expected] of [
      ["voice", "Bonk looks low risk."],
      ["chat", "🟢 Bonk: Looks okay."],
    ] as const) {
      const { llm, requests } = fakeLlm([callsTools(toolUse(TOOL_NAMES.check, { query: "bonk" })), timedOut]);
      const answer = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.check]: bonkResult }).tools }).ask({ text: "is bonk a good idea right now", profile, timeoutMs: 5_000 });
      expect(requests).toHaveLength(2);
      expect(answer.source).toBe("fallback");
      expect(answer.fallbackReason).toContain("out of time");
      expect(answer.text).toContain(expected);
      expect(answer.checked).toHaveLength(1);
    }
  });

  it("when time runs out and no token was checked, there is nothing to say", async () => {
    const { llm } = fakeLlm([
      callsTools(toolUse(TOOL_NAMES.trending, { limit: 5 })),
      () => {
        throw new Anthropic.APIConnectionTimeoutError({ message: "Request timed out." });
      },
    ]);
    const failure = await new CryptoAgent({ llm, tools: fakeTools({ [TOOL_NAMES.trending]: trendingResult }).tools })
      .ask({ text: "what's trending", profile: "voice", timeoutMs: 5_000 })
      .catch((err: unknown) => err);
    expect((failure as AgentError).kind).toBe("timeout");
  });

  it("a slow tool is cut off by the overall timeout", async () => {
    const { llm } = fakeLlm([callsTools(toolUse(TOOL_NAMES.trending, { limit: 5 }))]);
    const { tools } = fakeTools({ [TOOL_NAMES.trending]: () => new Promise<ToolOutcome>(() => undefined) });
    const started = Date.now();
    const failure = await new CryptoAgent({ llm, tools }).ask({ text: "what's trending", timeoutMs: 600 }).catch((err: unknown) => err);
    expect((failure as AgentError).kind).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("stops when the caller aborts", async () => {
    const controller = new AbortController();
    const { llm } = fakeLlm([callsTools(toolUse(TOOL_NAMES.trending, { limit: 5 }))]);
    const { tools } = fakeTools({ [TOOL_NAMES.trending]: () => new Promise<ToolOutcome>(() => undefined) });
    const pending = new CryptoAgent({ llm, tools }).ask({ text: "what's trending", signal: controller.signal }).catch((err: unknown) => err);
    setTimeout(() => controller.abort(), 20);
    const failure = await pending;
    expect((failure as AgentError).kind).toBe("aborted");
  });

  it("createAgent returns null without an Anthropic key", () => {
    expect(createAgent({ llm: null, tools: fakeTools().tools })).toBeNull();
  });

  it("fallbackText never contains anything but fixed wording and engine output", () => {
    expect(fallbackText("chat", [])).toContain("is BONK safe?");
    expect(fallbackText("voice", [])).toContain("is BONK safe?");
    expect(fallbackText("chat", [], true)).toContain("not something I can help with");
    expect(fallbackText("voice", [CHECKED])).toContain("Bonk looks low risk.");
  });
});

describe("tools on recorded Coingecko data", () => {
  const stack = createReplayStack();
  const guard = new GeckoGuard({ client: stack.client, resolver: stack.resolver, llm: null, now: stack.now });
  const tools = createAgentTools({ guard, client: stack.client, now: stack.now });

  it("check_token returns the engine's verdict and the card's own figures", async () => {
    const outcome = await tools.run(TOOL_NAMES.check, { query: "PEPE" });
    expect(outcome.isError).toBe(false);
    const data = JSON.parse(outcome.content) as Record<string, any>;
    expect(data).toMatchObject({
      found: true,
      token: "Pepe on SOL (PEPE)",
      contract_address: MINTS.pepeTop,
      verdict: "yellow",
      verdict_label: "🟡 Be careful",
      verdict_spoken: "medium risk",
    });
    expect(data["facts"]).toMatchObject({ liquidity: "$129.7K", holders: "24,630", listed_on_coingecko: "yes", creator_can_make_new_tokens: "no", coingecko_market_cap_rank: "#3,547" });
    expect(data["same_name"]).toMatch(/other Solana tokens use the name "pepe"/);
    expect(data["rated_by"]).toContain("Not a Coingecko rating");
    expect(outcome.checked).toHaveLength(1);
    expect(outcome.checked[0]!.assessed.report.verdict).toBe("yellow");
    expect(outcome.checked[0]!.sameNameCount).toBeGreaterThan(1);
    // Compact: a full check stays well under what a card holds.
    expect(outcome.content.length).toBeLessThan(4_000);
  });

  it("an identical call is answered from the tool cache", async () => {
    const before = stack.replay.calls.length;
    const again = await tools.run(TOOL_NAMES.check, { query: "PEPE" });
    expect(again.isError).toBe(false);
    expect(stack.replay.calls.length).toBe(before);
  });

  it("check_token by address checks exactly that token", async () => {
    const outcome = await tools.run(TOOL_NAMES.check, { query: MINTS.pepeFake });
    const data = JSON.parse(outcome.content) as Record<string, any>;
    expect(data).toMatchObject({ found: true, verdict: "red", verdict_label: "🔴 High risk", contract_address: MINTS.pepeFake });
    expect(data).not.toHaveProperty("same_name");
    expect(data["warning_signs"].length).toBeGreaterThan(0);
  });

  it("compare_tokens returns one row per token, each with its own verdict", async () => {
    const outcome = await tools.run(TOOL_NAMES.compare, { queries: [MINTS.bonk, MINTS.pepeFake] });
    const data = JSON.parse(outcome.content) as { tokens: Array<Record<string, any>> };
    expect(data.tokens.map((t) => t["verdict"])).toEqual(["yellow", "red"]);
    expect(outcome.checked.map((c) => c.assessed.facts.mint)).toEqual([MINTS.bonk, MINTS.pepeFake]);
  });

  it("search_tokens lists look-alikes with addresses and no verdicts", async () => {
    const outcome = await tools.run(TOOL_NAMES.search, { query: "pepe" });
    const data = JSON.parse(outcome.content) as { candidates: Array<Record<string, any>> };
    expect(data.candidates[0]).toMatchObject({ rank: 1, token: "Pepe on SOL (PEPE)", contract_address: MINTS.pepeTop, listed_on_coingecko: "yes" });
    expect(data.candidates.length).toBeGreaterThan(1);
    expect(outcome.content).not.toMatch(/"verdict/);
    expect(outcome.checked).toEqual([]);
  });

  it("rejects input the schema does not allow, without calling anything", async () => {
    for (const [name, input] of [
      [TOOL_NAMES.check, {}],
      [TOOL_NAMES.check, { query: "" }],
      [TOOL_NAMES.compare, { queries: ["bonk"] }],
      [TOOL_NAMES.trending, { limit: "five" }],
      ["transfer_funds", { to: "x" }],
    ] as const) {
      const outcome = await tools.run(name, input);
      expect(outcome.isError, name).toBe(true);
    }
  });

  it("never needed an unrecorded request", () => {
    expect(stack.replay.misses).toEqual([]);
  });
});

describe("tools on canned market data", () => {
  const NOW = new Date("2026-12-04T16:00:00.000Z");
  const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  const DAY = 86_400;
  const T0 = Date.parse("2026-11-28T00:00:00Z") / 1000;
  /** Seven daily candles, newest first as the API returns them: open 0.25 on day one, close 0.22 on the last. */
  const candles = [
    [T0 + 6 * DAY, 0.24, 0.245, 0.215, 0.22, 1_500_000],
    [T0 + 5 * DAY, 0.23, 0.25, 0.21, 0.24, 2_300_000],
    [T0 + 4 * DAY, 0.24, 0.246, 0.227, 0.23, 900_000],
    [T0 + 3 * DAY, 0.25, 0.252, 0.237, 0.24, 1_300_000],
    [T0 + 2 * DAY, 0.249, 0.251, 0.234, 0.25, 1_000_000],
    [T0 + 1 * DAY, 0.238, 0.254, 0.231, 0.249, 900_000],
    [T0, 0.25, 0.2505, 0.2335, 0.238, 700_000],
  ];

  function setup(overrides: Record<string, unknown> = {}) {
    const client = {
      supportsTokenOhlcv: true,
      getTrendingPools: vi.fn(async () => ({
        data: [
          pool("POOL1", "TOKENA", "2026-11-07T15:59:16Z", { price: "0.000179450032", change: "-23.041", volume: "47244.85", reserve: "34965.38", buys: 2398, sells: 847 }),
          pool("POOL2", "TOKENA", "2026-11-08T00:00:00Z", { price: "0.00018", change: "-22", volume: "100", reserve: "10", buys: 1, sells: 1 }),
          pool("POOL3", "So11111111111111111111111111111111111111112", "2024-01-01T00:00:00Z", { price: "63.5", change: "1", volume: "9000000", reserve: "5000000", buys: 10, sells: 10 }),
          pool("POOL4", "TOKENB", "2026-12-03T10:00:00Z", { price: "1.5", change: "412.4", volume: "2500000", reserve: "80000", buys: 9000, sells: 8000 }),
        ],
        included: [
          { id: "solana_TOKENA", type: "token", attributes: { address: "TOKENA", name: "BB84", symbol: "BB84", coingecko_coin_id: "bb84" } },
          { id: "solana_So11111111111111111111111111111111111111112", type: "token", attributes: { address: "So11111111111111111111111111111111111111112", name: "Wrapped SOL", symbol: "SOL", coingecko_coin_id: "wrapped-solana" } },
          { id: "solana_TOKENB", type: "token", attributes: { address: "TOKENB", name: "Jordglob", symbol: "JORD", coingecko_coin_id: null } },
        ],
      })),
      getTokenOhlcv: vi.fn(async () => ({ data: { attributes: { ohlcv_list: candles } }, meta: { base: { name: "Jupiter", symbol: "JUP", address: MINT } } })),
      getPoolOhlcv: vi.fn(async () => null),
      getToken: vi.fn(async () => null),
      getCoinsMarkets: vi.fn(async () => [
        { id: "a", symbol: "up", name: "Upcoin", current_price: 2, market_cap: 5_000_000, total_volume: 900_000, price_change_percentage_24h_in_currency: 41.26, price_change_percentage_7d_in_currency: 80.5 },
        { id: "b", symbol: "dn", name: "Downcoin", current_price: 0.5, market_cap: 9_000_000, total_volume: 400_000, price_change_percentage_24h_in_currency: -18.44, price_change_percentage_7d_in_currency: -30 },
        { id: "c", symbol: "flat", name: "Flatcoin", current_price: 1, market_cap: 1e9, total_volume: 5e8, price_change_percentage_24h_in_currency: 0.4, price_change_percentage_7d_in_currency: 0 },
        { id: "d", symbol: "thin", name: "Thincoin", current_price: 1, market_cap: 1e6, total_volume: 50, price_change_percentage_24h_in_currency: 900, price_change_percentage_7d_in_currency: 0 },
        { id: "e", symbol: "nodata", name: "Nodata", current_price: 1, market_cap: 1e6, total_volume: 1e6, price_change_percentage_24h_in_currency: null },
      ]),
      ...overrides,
    };
    const guard = { lookup: vi.fn(), resolve: vi.fn(async () => ({ kind: "mint" as const, mint: MINT })) };
    const tools = createAgentTools({ guard: guard as never, client: client as never, now: () => NOW });
    return { tools, client, guard };
  }

  function pool(address: string, base: string, created: string, v: { price: string; change: string; volume: string; reserve: string; buys: number; sells: number }) {
    return {
      id: `solana_${address}`,
      type: "pool" as const,
      attributes: {
        address,
        name: `${base} / SOL`,
        pool_created_at: created,
        base_token_price_usd: v.price,
        reserve_in_usd: v.reserve,
        volume_usd: { h24: v.volume },
        price_change_percentage: { h24: v.change },
        transactions: { h24: { buys: v.buys, sells: v.sells } },
      },
      relationships: { base_token: { data: { id: `solana_${base}`, type: "token" } }, quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112", type: "token" } } },
    };
  }

  it("trending_solana lists each token once, skips SOL itself, and carries no verdict", async () => {
    const { tools } = setup();
    const outcome = await tools.run(TOOL_NAMES.trending, { limit: 5 });
    const data = JSON.parse(outcome.content) as { tokens: Array<Record<string, any>>; note: string };
    expect(data.tokens).toEqual([
      { rank: 1, token: "BB84", contract_address: "TOKENA", price: "$0.000179", change_24h: "-23%", volume_24h: "$47.2K", trades_24h: "3,245", pool_size: "$35K", pool_age: "27 days", listed_on_coingecko: "yes" },
      { rank: 2, token: "Jordglob (JORD)", contract_address: "TOKENB", price: "$1.50", change_24h: "+412%", volume_24h: "$2.5M", trades_24h: "17,000", pool_size: "$80K", pool_age: "30 hours", listed_on_coingecko: "no" },
    ]);
    expect(data.note).toContain("not safety");
    expect(outcome.content).not.toMatch(/"verdict/);
    expect(outcome.checked).toEqual([]);
  });

  it("trending_solana clamps the limit", async () => {
    const { tools } = setup();
    const one = JSON.parse((await tools.run(TOOL_NAMES.trending, { limit: 1 })).content) as { tokens: unknown[] };
    expect(one.tokens).toHaveLength(1);
    const many = JSON.parse((await tools.run(TOOL_NAMES.trending, { limit: 500 })).content) as { tokens: unknown[] };
    expect(many.tokens).toHaveLength(2);
  });

  it("token_price_history summarizes the candles instead of dumping them, and does the arithmetic itself", async () => {
    const { tools, client } = setup();
    const outcome = await tools.run(TOOL_NAMES.history, { query: "jup", days: 7 });
    const data = JSON.parse(outcome.content) as Record<string, any>;
    expect(client.getTokenOhlcv).toHaveBeenCalledWith(MINT, "day", 7);
    expect(data).toMatchObject({
      token: "Jupiter (JUP)",
      contract_address: MINT,
      period: "last 7 days",
      from: "2026-11-28",
      to: "2026-12-04",
      start_price: "$0.25",
      end_price: "$0.22",
      change_over_period: "-12%",
      highest_price: "$0.254",
      lowest_price: "$0.21",
      traded_volume: "$8.6M",
      best_day: "2026-11-29: +4.6%",
      worst_day: "2026-12-04: -8.3%",
    });
    expect(outcome.content).not.toContain("ohlcv");
    expect(outcome.content.length).toBeLessThan(900);
  });

  it("token_price_history uses hourly candles for one day, and clamps the range", async () => {
    const { tools, client } = setup();
    await tools.run(TOOL_NAMES.history, { query: "jup", days: 1 });
    expect(client.getTokenOhlcv).toHaveBeenLastCalledWith(MINT, "hour", 24);
    await tools.run(TOOL_NAMES.history, { query: "jup", days: 9999 });
    expect(client.getTokenOhlcv).toHaveBeenLastCalledWith(MINT, "day", 180);
  });

  it("token_price_history falls back to the token's top pool when token OHLCV is not on the plan", async () => {
    const getPoolOhlcv = vi.fn(async () => ({ data: { attributes: { ohlcv_list: candles } } }));
    const getToken = vi.fn(async () => ({
      data: { id: `solana_${MINT}`, type: "token", attributes: { address: MINT }, relationships: { top_pools: { data: [{ id: "solana_TOPPOOL", type: "pool" }] } } },
      included: [{ id: "solana_TOPPOOL", type: "pool", attributes: { address: "TOPPOOL" } }],
    }));
    const { tools } = setup({ supportsTokenOhlcv: false, getTokenOhlcv: vi.fn(async () => null), getPoolOhlcv, getToken });
    const outcome = await tools.run(TOOL_NAMES.history, { query: MINT, days: 7 });
    expect(getPoolOhlcv).toHaveBeenCalledWith("TOPPOOL", MINT, "day", 7);
    expect(JSON.parse(outcome.content)).toMatchObject({ change_over_period: "-12%" });
  });

  it("token_price_history says so when there is no history", async () => {
    const { tools } = setup({ getTokenOhlcv: vi.fn(async () => ({ data: { attributes: { ohlcv_list: [] } } })) });
    const outcome = await tools.run(TOOL_NAMES.history, { query: "jup", days: 7 });
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toContain("No price history is available");
  });

  it("solana_top_movers ranks gainers and losers, leaving out thin and incomplete rows", async () => {
    const { tools, client } = setup();
    const outcome = await tools.run(TOOL_NAMES.movers, { limit: 3 });
    const data = JSON.parse(outcome.content) as { gainers: Array<Record<string, string>>; losers: Array<Record<string, string>>; scope: string };
    expect(client.getCoinsMarkets).toHaveBeenCalledWith("solana-ecosystem", 250);
    expect(data.gainers).toEqual([
      { coin: "Upcoin (UP)", price: "$2.00", change_24h: "+41.3%", change_7d: "+80.5%", market_cap: "$5M" },
      { coin: "Flatcoin (FLAT)", price: "$1.00", change_24h: "+0.4%", change_7d: "0%", market_cap: "$1B" },
    ]);
    expect(data.losers).toEqual([{ coin: "Downcoin (DN)", price: "$0.5", change_24h: "-18.4%", change_7d: "-30%", market_cap: "$9M" }]);
    expect(data.scope).toContain("Solana ecosystem");
  });

  it("solana_category_top keeps a theme's coins that are in the Solana list, ranked as asked", async () => {
    const coin = (id: string, name: string, cap: number, volume: number, change: number) => ({ id, symbol: id, name, current_price: 1, market_cap: cap, total_volume: volume, price_change_percentage_24h_in_currency: change, price_change_percentage_7d_in_currency: 0 });
    const lists: Record<string, unknown[]> = {
      "artificial-intelligence": [coin("big", "Bigbrain", 9e8, 1e6, 2), coin("eth", "Elsewhere", 5e9, 9e9, 50), coin("mid", "Midmind", 3e8, 8e6, -4)],
      "ai-agents": [coin("mid", "Midmind", 3e8, 8e6, -4), coin("tiny", "Tinybot", 1e6, 2e5, 30)],
      "solana-ecosystem": [coin("big", "Bigbrain", 9e8, 1e6, 2), coin("mid", "Midmind", 3e8, 8e6, -4), coin("tiny", "Tinybot", 1e6, 2e5, 30), coin("other", "Not AI", 1e10, 1e9, 1)],
    };
    const getCoinsMarkets = vi.fn(async (category: string) => lists[category] ?? []);
    const { tools } = setup({ getCoinsMarkets });

    const byCap = JSON.parse((await tools.run(TOOL_NAMES.category, { category: "ai", rank_by: "market_cap", limit: 2 })).content) as { scope: string; coins: Array<Record<string, unknown>> };
    expect(byCap.scope).toBe("AI coins in Coingecko's Solana ecosystem list, ranked by market cap");
    // Elsewhere is an AI coin that is not on Solana, and Midmind is in both AI lists but counted once.
    expect(byCap.coins.map((c) => c["coin"])).toEqual(["Bigbrain (BIG)", "Midmind (MID)"]);
    expect(byCap.coins[0]).toMatchObject({ rank: 1, market_cap: "$900M", change_24h: "+2%" });
    expect(getCoinsMarkets.mock.calls.map(([category]) => category).sort()).toEqual(["ai-agents", "artificial-intelligence", "solana-ecosystem"]);

    const traded = JSON.parse((await tools.run(TOOL_NAMES.category, { category: "ai", rank_by: "volume_24h", limit: 5 })).content) as { coins: Array<Record<string, unknown>> };
    expect(traded.coins.map((c) => c["coin"])).toEqual(["Midmind (MID)", "Bigbrain (BIG)", "Tinybot (TINY)"]);
    const gainers = JSON.parse((await tools.run(TOOL_NAMES.category, { category: "ai", rank_by: "change_24h", limit: 1 })).content) as { coins: Array<Record<string, unknown>> };
    expect(gainers.coins.map((c) => c["coin"])).toEqual(["Tinybot (TINY)"]);
  });

  it("solana_category_top reads Solana memes from their own list, and says so when a kind has no coins", async () => {
    const getCoinsMarkets = vi.fn(async (category: string) => (category === "solana-meme-coins" ? [{ id: "m", symbol: "mm", name: "Memer", current_price: 1, market_cap: 5e6, total_volume: 1e6, price_change_percentage_24h_in_currency: 1 }] : []));
    const { tools } = setup({ getCoinsMarkets });
    const memes = JSON.parse((await tools.run(TOOL_NAMES.category, { category: "meme", rank_by: "market_cap", limit: 3 })).content) as { coins: Array<Record<string, unknown>> };
    expect(memes.coins.map((c) => c["coin"])).toEqual(["Memer (MM)"]);
    expect(getCoinsMarkets).toHaveBeenCalledTimes(1);

    const none = JSON.parse((await tools.run(TOOL_NAMES.category, { category: "gaming", rank_by: "market_cap", limit: 3 })).content) as { coins: unknown[]; message: string };
    expect(none.coins).toEqual([]);
    expect(none.message).toContain("No Gaming coins");
    expect((await tools.run(TOOL_NAMES.category, { category: "socks", rank_by: "market_cap", limit: 3 })).isError).toBe(true);
  });

  it("a data-source failure comes back as a plain-English error result, never an exception", async () => {
    const { CoinGeckoError } = await import("../src/coingecko/client.js");
    const errors: string[] = [];
    const client = { getTrendingPools: vi.fn(async () => Promise.reject(new CoinGeckoError("Coingecko rate limit reached", "rate_limit", 429))) };
    const tools = createAgentTools({ guard: { lookup: vi.fn(), resolve: vi.fn() } as never, client: client as never, onError: (tool, message) => errors.push(`${tool}: ${message}`) });
    const outcome = await tools.run(TOOL_NAMES.trending, { limit: 5 });
    expect(outcome).toMatchObject({ isError: true, checked: [] });
    expect(outcome.content).toContain("rate limited");
    expect(errors).toEqual(["trending_solana: CoinGeckoError: Coingecko rate limit reached"]);
    // Failures are not cached: the next call tries again.
    await tools.run(TOOL_NAMES.trending, { limit: 5 });
    expect(client.getTrendingPools).toHaveBeenCalledTimes(2);
  });
});

describe("conversation memory", () => {
  it("keeps the last six turns per chat, oldest first", () => {
    const memory = new ConversationMemory();
    for (let i = 1; i <= 8; i++) memory.add(7, { user: `q${i}`, assistant: `a${i}` });
    expect(memory.get(7).map((t) => t.user)).toEqual(["q3", "q4", "q5", "q6", "q7", "q8"]);
    expect(memory.get(8)).toEqual([]);
  });

  it("forgets a chat 30 minutes after its last message", () => {
    let now = 0;
    const memory = new ConversationMemory({ now: () => now });
    memory.add(7, { user: "q", assistant: "a" });
    now += 29 * 60_000;
    expect(memory.get(7)).toHaveLength(1);
    memory.add(7, { user: "q2", assistant: "a2" });
    now += 29 * 60_000;
    expect(memory.get(7)).toHaveLength(2);
    now += 2 * 60_000;
    expect(memory.get(7)).toEqual([]);
    expect(memory.size).toBe(0);
  });

  it("is bounded: long messages are clipped and the least recent chat is dropped", () => {
    const memory = new ConversationMemory({ maxConversations: 2, maxChars: 10 });
    memory.add("a", { user: "x".repeat(50), assistant: "y".repeat(50) });
    expect(memory.get("a")[0]).toEqual({ user: "x".repeat(10), assistant: "y".repeat(10) });
    memory.add("b", { user: "q", assistant: "a" });
    memory.add("c", { user: "q", assistant: "a" });
    expect(memory.get("a")).toEqual([]);
    expect(memory.size).toBe(2);
  });
});

describe("rate limiter", () => {
  it("allows 20 calls an hour per chat, then says how long to wait", () => {
    let now = 1_000_000;
    const limiter = new RateLimiter({ now: () => now });
    for (let i = 0; i < 20; i++) {
      expect(limiter.take(7).ok).toBe(true);
      now += 60_000;
    }
    const refused = limiter.take(7);
    expect(refused).toEqual({ ok: false, retryAfterMs: 40 * 60_000 });
    // Another chat is unaffected.
    expect(limiter.take(8)).toEqual({ ok: true, remaining: 19 });
    // The window slides: once the oldest call is an hour old, one more is allowed.
    now += 40 * 60_000;
    expect(limiter.take(7).ok).toBe(true);
    expect(limiter.take(7).ok).toBe(false);
  });

  it("a refused call is not counted", () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 1, windowMs: 1_000, now: () => now });
    expect(limiter.take("k").ok).toBe(true);
    for (let i = 0; i < 5; i++) expect(limiter.take("k").ok).toBe(false);
    now = 1_000;
    expect(limiter.take("k").ok).toBe(true);
  });
});
