import { describe, expect, it, vi } from "vitest";
import type { Llm } from "../src/llm/client.js";
import { explainReport, inventedNumbers, numbersIn, templateExplanation } from "../src/llm/explain.js";
import { parseIntent } from "../src/llm/intent.js";
import { assessRisk } from "../src/risk/engine.js";
import { healthyFacts } from "./helpers/facts.js";

const redReport = assessRisk(healthyFacts({ liquidityUsd: 84.82, holderCount: 43, top10HolderPct: 99.9997, coingeckoListed: false }));
const greenReport = assessRisk(healthyFacts());
const input = { tokenLabel: "Pepe (PEPE)", report: redReport };

function words(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Stand-in for the Anthropic client: returns canned responses, makes no network call. */
function fakeLlm(overrides: { betaCreate?: unknown; create?: unknown; parse?: unknown }, explainModel = "claude-sonnet-5-5"): Llm {
  return {
    intentModel: "claude-haiku-5-5",
    explainModel,
    client: {
      beta: { messages: { create: overrides.betaCreate ?? vi.fn() } },
      messages: { create: overrides.create ?? vi.fn(), parse: overrides.parse ?? vi.fn() },
    },
  } as unknown as Llm;
}

const textMessage = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "thinking", thinking: "" }, { type: "text", text }] });

describe("template explanation (no Anthropic key)", () => {
  it("is built only from the report's own sentences and stays short", () => {
    const text = templateExplanation(input);
    expect(text.startsWith("Pepe (PEPE) shows serious warning signs.")).toBe(true);
    expect(text).toContain("$84.82");
    expect(text).toContain("99.99%");
    expect(words(text)).toBeLessThanOrEqual(120);
    expect(inventedNumbers(text, redReport.reasons.map((r) => r.text).join(" "))).toEqual([]);
  });

  it("never calls a green token safe", () => {
    const text = templateExplanation({ tokenLabel: "Solid Test Token (SOLID)", report: greenReport });
    expect(text).toContain("looks okay on the checks we ran");
    expect(text).toContain("can still lose value");
    expect(text.toLowerCase()).not.toMatch(/\b(is|it's|its) safe\b/);
    expect(words(text)).toBeLessThanOrEqual(120);
  });

  it("explainReport without an LLM returns the template", async () => {
    await expect(explainReport(input, { llm: null })).resolves.toEqual({ text: templateExplanation(input), source: "template" });
  });
});

describe("number guard", () => {
  it("extracts and normalizes numbers", () => {
    expect([...numbersIn("$1,015,157 holders, 40.70% and 0.50")]).toEqual(["1015157", "40.7", "0.5"]);
  });

  it("flags numbers that are not in the source", () => {
    const source = "About $84.82 is available. The 10 biggest wallets hold 99.99% of all tokens. Only 43 wallets.";
    expect(inventedNumbers("Only $84.82 can be sold, and 43 wallets hold it.", source)).toEqual([]);
    expect(inventedNumbers("Roughly $85 is available.", source)).toEqual(["85"]);
    expect(inventedNumbers("It could drop 50% tomorrow.", source)).toEqual(["50"]);
  });
});

describe("LLM explanation", () => {
  it("uses Claude's text when it only rephrases the facts", async () => {
    const reply = "This one looks dangerous. Only about $84.82 is there to buy it back from you, and just 43 wallets hold it.";
    const betaCreate = vi.fn(async () => textMessage(reply));
    const result = await explainReport(input, { llm: fakeLlm({ betaCreate }) });
    expect(result).toEqual({ text: reply, source: "llm" });

    const [params] = betaCreate.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params["model"]).toBe("claude-sonnet-5-5");
    expect(params["output_config"]).toEqual({ effort: "low" });
    expect(params["fallbacks"]).toBe("default");
    // Parameters the current models reject must not be sent.
    for (const banned of ["temperature", "top_p", "top_k", "tool_choice", "thinking"]) expect(params).not.toHaveProperty(banned);
    // The model sees the engine's sentences, and nothing else about the token.
    const payload = (params["messages"] as Array<{ content: string }>)[0]!.content;
    expect(payload).toContain("$84.82");
    expect(payload).toContain("red: serious warning signs");
  });

  it("rejects a reply that adds a number and falls back to the template", async () => {
    const onRejected = vi.fn();
    const betaCreate = vi.fn(async () => textMessage("Only $84.82 is available, so you could lose 90% of your money within 3 days."));
    const result = await explainReport(input, { llm: fakeLlm({ betaCreate }), onRejected });
    expect(result.source).toBe("template");
    expect(result.text).toBe(templateExplanation(input));
    expect(onRejected.mock.calls[0]?.[0]).toContain("90");
  });

  it("falls back to the template on refusal, truncation, empty text, or an API error", async () => {
    for (const betaCreate of [
      vi.fn(async () => textMessage("", "refusal")),
      vi.fn(async () => textMessage("Only $84.82", "max_tokens")),
      vi.fn(async () => ({ stop_reason: "end_turn", content: [] })),
      vi.fn(async () => {
        throw new Error("network down");
      }),
    ]) {
      const result = await explainReport(input, { llm: fakeLlm({ betaCreate }) });
      expect(result).toEqual({ text: templateExplanation(input), source: "template" });
    }
  });

  it("uses the stable endpoint without the fallback beta for models that do not support it", async () => {
    const betaCreate = vi.fn();
    const create = vi.fn(async () => textMessage("Only about $84.82 is available."));
    const result = await explainReport(input, { llm: fakeLlm({ betaCreate, create }, "claude-haiku-5-5") });
    expect(result.source).toBe("llm");
    expect(betaCreate).not.toHaveBeenCalled();
    const [params] = create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params).not.toHaveProperty("fallbacks");
    expect(params).not.toHaveProperty("betas");
  });
});

describe("LLM intent parsing", () => {
  it("maps structured output to an Intent and drops nulls", async () => {
    const parse = vi.fn(async () => ({
      stop_reason: "end_turn",
      parsed_output: { type: "buy", token: " BONK ", other_token: null, amount: 0.5, currency: "SOL" },
    }));
    const intent = await parseIntent("could you grab me half a sol of bonk please", { llm: fakeLlm({ parse }) });
    expect(intent).toEqual({ type: "buy", token: "BONK", amount: 0.5, currency: "SOL", source: "llm" });

    const [params] = parse.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(params["model"]).toBe("claude-haiku-5-5");
    expect(params).not.toHaveProperty("tool_choice");
    expect(params).not.toHaveProperty("temperature");
    expect((params["output_config"] as { effort: string; format: unknown }).effort).toBe("low");
    expect((params["output_config"] as { format: unknown }).format).toBeDefined();
  });

  it("skips the LLM for a bare ticker", async () => {
    const parse = vi.fn();
    await expect(parseIntent("BONK", { llm: fakeLlm({ parse }) })).resolves.toMatchObject({ type: "explain", token: "BONK", source: "regex" });
    expect(parse).not.toHaveBeenCalled();
  });

  it("falls back to regex when Claude errors, refuses, or returns nothing", async () => {
    const onLlmError = vi.fn();
    const failing = fakeLlm({ parse: vi.fn(async () => { throw new Error("timeout"); }) });
    await expect(parseIntent("is BONK safe?", { llm: failing, onLlmError })).resolves.toMatchObject({ type: "explain", token: "BONK", source: "regex" });
    expect(onLlmError).toHaveBeenCalledOnce();

    const refusing = fakeLlm({ parse: vi.fn(async () => ({ stop_reason: "refusal", parsed_output: null })) });
    await expect(parseIntent("sell half my WIF", { llm: refusing })).resolves.toMatchObject({ type: "sell", token: "WIF", source: "regex" });
  });
});
