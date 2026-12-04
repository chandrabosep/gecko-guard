import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../src/config.js";

const base = { TELEGRAM_BOT_TOKEN: "123:abc", COINGECKO_API_KEY: "CG-key" };

describe("config", () => {
  it("defaults to the demo plan and the documented Claude models", () => {
    const config = loadConfig(base);
    expect(config.coingecko).toEqual({ apiKey: "CG-key", plan: "demo" });
    expect(config.anthropic).toEqual({ apiKey: undefined, intentModel: "claude-haiku-5-5", explainModel: "claude-sonnet-5-5" });
  });

  it("accepts the pro plan and model overrides", () => {
    const config = loadConfig({ ...base, COINGECKO_PLAN: "PRO", ANTHROPIC_API_KEY: "sk-test", CLAUDE_INTENT_MODEL: "claude-sonnet-5-5", CLAUDE_EXPLAIN_MODEL: "claude-opus-5-5" });
    expect(config.coingecko.plan).toBe("pro");
    expect(config.anthropic).toEqual({ apiKey: "sk-test", intentModel: "claude-sonnet-5-5", explainModel: "claude-opus-5-5" });
  });

  it("rejects an unknown plan and a missing bot token", () => {
    expect(() => loadConfig({ ...base, COINGECKO_PLAN: "analyst" })).toThrow(ConfigError);
    expect(() => loadConfig({ COINGECKO_API_KEY: "k" })).toThrow(/TELEGRAM_BOT_TOKEN/);
  });

  it("treats the .env.example placeholders as not set", () => {
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: "your-telegram-bot-token" })).toThrow(ConfigError);
    const config = loadConfig({ ...base, COINGECKO_API_KEY: "your-coingecko-api-key", ANTHROPIC_API_KEY: "" });
    expect(config.coingecko.apiKey).toBeUndefined();
    expect(config.anthropic.apiKey).toBeUndefined();
  });

  it("never includes secret values in the loggable summary", () => {
    const summary = JSON.stringify(describeConfig(loadConfig({ ...base, ANTHROPIC_API_KEY: "sk-secret-value" })));
    expect(summary).not.toContain("CG-key");
    expect(summary).not.toContain("sk-secret-value");
    expect(summary).not.toContain("123:abc");
  });
});
