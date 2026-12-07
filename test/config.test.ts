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
    expect(config.http).toEqual({ port: 3000, publicBaseUrl: undefined, assetBaseUrl: undefined });
    expect(config.alexa).toEqual({ skillId: undefined, verifySignature: true, dynamicEntities: true });
    expect(config.dataDir).toBe("./data");
  });

  it("finds the address for its own pictures from Render when PUBLIC_BASE_URL is not set, and never turns wallets on with it", () => {
    const onRender = loadConfig({ ...base, RENDER_EXTERNAL_URL: "https://gecko-guard.onrender.com" });
    expect(onRender.http.assetBaseUrl).toBe("https://gecko-guard.onrender.com");
    expect(onRender.http.publicBaseUrl).toBeUndefined();

    const both = loadConfig({ ...base, PUBLIC_BASE_URL: "https://guard.example", RENDER_EXTERNAL_URL: "https://gecko-guard.onrender.com" });
    expect(both.http.assetBaseUrl).toBe("https://guard.example");

    expect(loadConfig({ ...base, RENDER_EXTERNAL_URL: "http://plain.example" }).http.assetBaseUrl).toBeUndefined();
    expect(loadConfig({ ...base, RENDER_EXTERNAL_URL: "not a url" }).http.assetBaseUrl).toBeUndefined();
  });

  it("reads PORT, DATA_DIR, ALEXA_SKILL_ID and PUBLIC_BASE_URL", () => {
    const config = loadConfig({
      ...base,
      PORT: "8080",
      DATA_DIR: "/data",
      ALEXA_SKILL_ID: "amzn1.ask.skill.00000000-0000-4000-8000-000000000000",
      PUBLIC_BASE_URL: "https://gecko-guard.fly.dev/",
    });
    expect(config.http).toEqual({ port: 8080, publicBaseUrl: "https://gecko-guard.fly.dev", assetBaseUrl: "https://gecko-guard.fly.dev" });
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

  it("trading limits default to a small trade, and take their values from the environment", () => {
    const defaults = loadConfig(base);
    expect(defaults.trading).toEqual({ maxTradeUsd: 50, maxSlippageBps: 300, maxPriceImpactPct: 3, strictCsp: true });
    expect(defaults.solana.rpcUrl).toBeUndefined();
    expect(defaults.jupiter.apiKey).toBeUndefined();

    const set = loadConfig({ ...base, MAX_TRADE_USD: "5", MAX_SLIPPAGE_BPS: "100", MAX_PRICE_IMPACT_PCT: "1.5", JUPITER_API_KEY: "jup_abc", WALLET_PAGES_CSP: "false" });
    expect(set.trading).toEqual({ maxTradeUsd: 5, maxSlippageBps: 100, maxPriceImpactPct: 1.5, strictCsp: false });
    expect(set.jupiter.apiKey).toBe("jup_abc");
    expect(describeConfig(set)).toMatchObject({ maxTradeUsd: 5, maxSlippageBps: 100, maxPriceImpactPct: 1.5, jupiterKey: "set" });
  });

  it("a typo in a trading limit stops the app instead of falling back to a default", () => {
    expect(() => loadConfig({ ...base, MAX_TRADE_USD: "fifty" })).toThrow(/MAX_TRADE_USD/);
    expect(() => loadConfig({ ...base, MAX_TRADE_USD: "0" })).toThrow(/MAX_TRADE_USD/);
    expect(() => loadConfig({ ...base, MAX_TRADE_USD: "-10" })).toThrow(/MAX_TRADE_USD/);
    expect(() => loadConfig({ ...base, MAX_SLIPPAGE_BPS: "50%" })).toThrow(/MAX_SLIPPAGE_BPS/);
    expect(() => loadConfig({ ...base, MAX_SLIPPAGE_BPS: "9000" })).toThrow(/MAX_SLIPPAGE_BPS/);
    expect(() => loadConfig({ ...base, MAX_PRICE_IMPACT_PCT: "100" })).toThrow(/MAX_PRICE_IMPACT_PCT/);
    expect(() => loadConfig({ ...base, WALLET_PAGES_CSP: "off" })).toThrow(/WALLET_PAGES_CSP/);
    // Empty means "not set".
    expect(loadConfig({ ...base, MAX_TRADE_USD: "" }).trading.maxTradeUsd).toBe(50);
  });

  it("takes the RPC address from SOLANA_RPC_URL (or the older HELIUS_RPC_URL) and never shows it", () => {
    const helius = "https://mainnet.helius-rpc.com/?api-key=SECRET-RPC-KEY";
    expect(loadConfig({ ...base, SOLANA_RPC_URL: helius }).solana.rpcUrl).toBe(helius);
    expect(loadConfig({ ...base, HELIUS_RPC_URL: helius }).solana.rpcUrl).toBe(helius);
    expect(loadConfig({ ...base, SOLANA_RPC_URL: "https://rpc.example", HELIUS_RPC_URL: helius }).solana.rpcUrl).toBe("https://rpc.example");
    const summary = JSON.stringify(describeConfig(loadConfig({ ...base, SOLANA_RPC_URL: helius, JUPITER_API_KEY: "jup_SECRET" })));
    expect(summary).not.toContain("SECRET-RPC-KEY");
    expect(summary).not.toContain("helius");
    expect(summary).not.toContain("jup_SECRET");
    expect(summary).toContain("custom (set)");
    // A malformed value is rejected without being echoed back.
    const err = (() => {
      try {
        loadConfig({ ...base, SOLANA_RPC_URL: "SECRET-RPC-KEY not a url" });
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect(err?.message).not.toContain("SECRET-RPC-KEY");
  });

  it("says in the summary whether wallets can be connected", () => {
    expect(String(describeConfig(loadConfig(base))["walletPages"])).toContain("PUBLIC_BASE_URL not set");
    expect(describeConfig(loadConfig({ ...base, PUBLIC_BASE_URL: "https://abc.ngrok-free.app" }))["walletPages"]).toBe("https://abc.ngrok-free.app/w");
  });

  it("never includes secret values in the loggable summary", () => {
    const summary = JSON.stringify(describeConfig(loadConfig({ ...base, ANTHROPIC_API_KEY: "sk-secret-value" })));
    expect(summary).not.toContain("CG-key");
    expect(summary).not.toContain("sk-secret-value");
    expect(summary).not.toContain("123:abc");
  });
});
