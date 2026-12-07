import { existsSync } from "node:fs";
import { InlineKeyboard } from "grammy";
import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../src/agent/tools.js";
import { BANNER_VERSION, bannerUrl, sendOptions, TELEGRAM_ASSETS_PATH, type Banner } from "../src/bot/banner.js";
import { agentReplyMessage, askForTokenMessage, linkedMessage, startMessage, TRENDING_TOOL, verdictCard } from "../src/bot/messages.js";
import { templateExplanation } from "../src/llm/explain.js";
import { assessRisk } from "../src/risk/engine.js";
import { TELEGRAM_ASSETS_DIR } from "../src/server.js";
import { tokenLabel } from "../src/service.js";
import { healthyFacts } from "./helpers/facts.js";

const BASE = "https://gecko.example";
const ALL: Banner[] = ["welcome", "green", "yellow", "red", "wallet", "trade", "linked", "trending"];

describe("banner pictures", () => {
  it("every banner has a file in web/telegram", () => {
    for (const banner of ALL) expect(existsSync(`${TELEGRAM_ASSETS_DIR}banner-${banner}.jpg`), banner).toBe(true);
  });

  it("builds the address from the public base, without a doubled slash", () => {
    expect(bannerUrl(`${BASE}/`, "red")).toBe(`${BASE}${TELEGRAM_ASSETS_PATH}/banner-red.jpg?v=${BANNER_VERSION}`);
  });

  it("shows the picture large and above the text", () => {
    expect(sendOptions(startMessage("Ada"), BASE).link_preview_options).toEqual({
      url: bannerUrl(BASE, "welcome"),
      prefer_large_media: true,
      show_above_text: true,
    });
  });

  it("sends no preview without a public address, or for a message with no banner", () => {
    expect(sendOptions(startMessage("Ada")).link_preview_options).toEqual({ is_disabled: true });
    expect(sendOptions(startMessage("Ada"), null).link_preview_options).toEqual({ is_disabled: true });
    expect(sendOptions(askForTokenMessage(), BASE).link_preview_options).toEqual({ is_disabled: true });
  });

  it("keeps HTML and the keyboard", () => {
    const keyboard = new InlineKeyboard().text("Go", "go");
    const options = sendOptions({ text: "x", keyboard }, BASE);
    expect(options.parse_mode).toBe("HTML");
    expect(options.reply_markup).toBe(keyboard);
    expect("reply_markup" in sendOptions({ text: "x" }, BASE)).toBe(false);
  });
});

describe("which messages carry a banner", () => {
  it("a verdict card's banner is its verdict", () => {
    const facts = healthyFacts();
    const report = assessRisk(facts);
    const check = { facts, report, explanation: { text: templateExplanation({ tokenLabel: tokenLabel(facts), report }), source: "template" as const } };
    const card = verdictCard(check, { query: null, alternativesCount: 0, otherChainCount: 0, notes: [] });
    expect(card.banner).toBe(report.verdict);
  });

  it("the welcome and the Alexa link confirmation have theirs", () => {
    expect(startMessage().banner).toBe("welcome");
    expect(linkedMessage().banner).toBe("linked");
  });

  it("an answer that used the trending tool gets the trending banner, others none", () => {
    expect(TRENDING_TOOL).toBe(TOOL_NAMES.trending);
    expect(agentReplyMessage({ text: "Hot today", toolsUsed: [TOOL_NAMES.trending], checked: [] }).banner).toBe("trending");
    expect(agentReplyMessage({ text: "A rug pull is", toolsUsed: [], checked: [] }).banner).toBeUndefined();
  });
});
