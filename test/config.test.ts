import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../src/config.js";

const base = { TELEGRAM_BOT_TOKEN: "123:abc", COINGECKO_API_KEY: "CG-key" };

describe("config", () => {
  it("defaults to the demo plan and the documented Claude models", () => {
    const config = loadConfig(base);
    expect(config.coingecko).toEqual({ apiKey: "CG-key", plan: "demo" });
    expect(config.anthropic).toEqual({
      apiKey: undefined,
      intentModel: "claude-haiku-5-5",
      explainModel: "claude-sonnet-5-5",
      agentModel: "claude-opus-5-5",
      agentVoiceModel: "claude-haiku-5-5",
    });
  });

  it("accepts the pro plan and model overrides", () => {
    const config = loadConfig({
      ...base,
      COINGECKO_PLAN: "PRO",
      ANTHROPIC_API_KEY: "sk-test",
      CLAUDE_INTENT_MODEL: "claude-sonnet-5-5",
      CLAUDE_EXPLAIN_MODEL: "claude-opus-5-5",
      AGENT_MODEL: "claude-sonnet-5-5",
      AGENT_VOICE_MODEL: " claude-sonnet-5-5 ",
    });
    expect(config.coingecko.plan).toBe("pro");
    expect(config.anthropic).toEqual({
      apiKey: "sk-test",
      intentModel: "claude-sonnet-5-5",
      explainModel: "claude-opus-5-5",
      agentModel: "claude-sonnet-5-5",
      agentVoiceModel: "claude-sonnet-5-5",
    });
    expect(describeConfig(config)).toMatchObject({ agentModel: "claude-sonnet-5-5", agentVoiceModel: "claude-sonnet-5-5" });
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

  it("defaults for the HTTP server, Alexa and the data folder", () => {
    const config = loadConfig(base);
    expect(config.http).toEqual({ port: 3000, publicBaseUrl: undefined });
    expect(config.alexa).toEqual({ skillId: undefined, verifySignature: true, dynamicEntities: true });
    expect(config.dataDir).toBe("./data");
  });

  it("reads PORT, DATA_DIR, ALEXA_SKILL_ID and PUBLIC_BASE_URL", () => {
    const config = loadConfig({
      ...base,
      PORT: "8080",
      DATA_DIR: "/data",
      ALEXA_SKILL_ID: "amzn1.ask.skill.00000000-0000-4000-8000-000000000000",
      PUBLIC_BASE_URL: "https://gecko-guard.fly.dev/",
    });
    expect(config.http).toEqual({ port: 8080, publicBaseUrl: "https://gecko-guard.fly.dev" });
    expect(config.alexa.skillId).toBe("amzn1.ask.skill.00000000-0000-4000-8000-000000000000");
    expect(config.dataDir).toBe("/data");
    expect(describeConfig(config)["alexaEndpoint"]).toBe("https://gecko-guard.fly.dev/alexa");
  });

  it("rejects a bad port, a non-https public URL and a malformed skill id", () => {
    expect(() => loadConfig({ ...base, PORT: "http" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, PORT: "70000" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, PUBLIC_BASE_URL: "http://example.com" })).toThrow(/https/);
    expect(() => loadConfig({ ...base, PUBLIC_BASE_URL: "not a url" })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => loadConfig({ ...base, ALEXA_SKILL_ID: "my-skill" })).toThrow(/ALEXA_SKILL_ID/);
  });

  it("signature verification is on unless switched off explicitly, and can never be off in production", () => {
    expect(loadConfig({ ...base, ALEXA_VERIFY_SIGNATURE: "" }).alexa.verifySignature).toBe(true);
    expect(loadConfig({ ...base, ALEXA_VERIFY_SIGNATURE: "TRUE" }).alexa.verifySignature).toBe(true);
    expect(loadConfig({ ...base, ALEXA_VERIFY_SIGNATURE: "false" }).alexa.verifySignature).toBe(false);
    expect(() => loadConfig({ ...base, ALEXA_VERIFY_SIGNATURE: "no" })).toThrow(/ALEXA_VERIFY_SIGNATURE/);
    expect(() => loadConfig({ ...base, ALEXA_VERIFY_SIGNATURE: "false", NODE_ENV: "production" })).toThrow(/only for local tests/);
    expect(loadConfig({ ...base, NODE_ENV: "production" }).alexa.verifySignature).toBe(true);
  });

  it("dynamic entities are on unless switched off", () => {
    expect(loadConfig(base).alexa.dynamicEntities).toBe(true);
    expect(loadConfig({ ...base, ALEXA_DYNAMIC_ENTITIES: "" }).alexa.dynamicEntities).toBe(true);
    expect(loadConfig({ ...base, ALEXA_DYNAMIC_ENTITIES: "False" }).alexa.dynamicEntities).toBe(false);
    expect(describeConfig(loadConfig({ ...base, ALEXA_DYNAMIC_ENTITIES: "false" }))["alexaDynamicEntities"]).toBe(false);
    expect(() => loadConfig({ ...base, ALEXA_DYNAMIC_ENTITIES: "off" })).toThrow(/ALEXA_DYNAMIC_ENTITIES/);
  });

  it("never includes secret values in the loggable summary", () => {
    const summary = JSON.stringify(describeConfig(loadConfig({ ...base, ANTHROPIC_API_KEY: "sk-secret-value" })));
    expect(summary).not.toContain("CG-key");
    expect(summary).not.toContain("sk-secret-value");
    expect(summary).not.toContain("123:abc");
  });
});
