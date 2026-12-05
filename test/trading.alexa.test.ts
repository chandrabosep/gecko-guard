import { describe, expect, it } from "vitest";
import { createAlexaSkill } from "../src/alexa/skill.js";
import { voicePortfolio, VOICE_WORD_LIMIT, wordCount } from "../src/alexa/voice.js";
import { createTelegramNotifier, tradeRequestFromVoice } from "../src/bot/notifier.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { intentRequest, invoke, matched, TEST_USER_ID } from "./helpers/alexa.js";
import { buttonsOf, tokenInLink, tradingStack, TEST_CHAT, type TradingStackOptions } from "./helpers/trading.js";

/**
 * Voice to phone: the Alexa skill, the real Telegram notifier and the real
 * trade desk, with Jupiter and CoinGecko replaced by stand-ins. Voice can ask
 * for a trade card. It cannot approve one.
 */

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const ADDRESS_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/;

async function setup(options: TradingStackOptions & { linked?: boolean } = {}) {
  const stack = tradingStack(options);
  await stack.ready;
  stack.desk.attach(stack.api);
  const store = new MemoryLinkStore();
  if (options.linked !== false) await store.link({ alexaUserId: TEST_USER_ID, chatId: TEST_CHAT, linkedAt: "2026-12-04T16:00:00.000Z" });
  const skill = createAlexaSkill({
    guard: {
      lookup: async () => ({ kind: "empty" as const }),
      explain: async () => {
        throw new Error("not used");
      },
    },
    linker: new AccountLinker(store),
    phone: createTelegramNotifier(stack.api, stack.desk),
    tickerOf: (coinId) => ({ bonk: "bonk" })[coinId],
  });
  return { ...stack, skill };
}

const buySlots = { amount: "500", currency: matched("rupees", "INR"), token: matched("bonk", "bonk") };

describe("Alexa: buy and sell end in a trade card on the phone", () => {
  it("a spoken yes sends the trade card with approval buttons, and Alexa says it is waiting for approval", async () => {
    const h = await setup();
    const asked = await invoke(h.skill, intentRequest("BuyIntent", buySlots));
    expect(asked.text).toBe("You want to buy 500 rupees of bonk. Should I send it to your phone for approval?");
    // Nothing was looked up, quoted or sent before the yes.
    expect(h.sent).toEqual([]);
    expect(h.calls.orders).toEqual([]);

    const reply = await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toBe("I've sent it to your phone for approval. Nothing is bought until you approve it in your wallet. Anything else?");
    expect(reply.text).not.toMatch(EMOJI_RE);
    expect(reply.attributes).not.toHaveProperty("pendingTrade");

    expect(h.sent).toHaveLength(1);
    const card = h.sent[0]!;
    expect(card.chatId).toBe(TEST_CHAT);
    expect(card.text).toMatch(/^🎙 <i>You asked Alexa to buy<\/i>\n\n🧾 <b>Buy BONK<\/b> · waiting for your approval/);
    expect(card.text).toContain("₹500 at 1 SOL = ₹5,262.79 (CoinGecko rate)");
    expect(card.text).toContain("Risk check: <b>Looks okay</b>");
    expect(card.text).toContain("<b>Nothing happens until you approve in your wallet.</b>");
    expect(buttonsOf(card).map((b) => b.text)).toEqual(["Approve in Phantom", "Approve in Solflare", "Cancel"]);

    // The card is an ordinary trade plan for the linked chat's wallet, waiting. Voice sent nothing to Jupiter but a quote.
    const plan = h.trades!.byToken(tokenInLink(buttonsOf(card)[0]?.url));
    expect(plan).toMatchObject({ chatId: TEST_CHAT, wallet: h.wallet.address, origin: "alexa", status: "pending", side: "buy" });
    expect(h.calls.executes).toEqual([]);
    expect(h.calls.sends).toEqual([]);
  });

  it("the old 'arrives in the next phase' message is gone", async () => {
    const h = await setup();
    const asked = await invoke(h.skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(`${reply.text} ${h.sent.map((m) => m.text).join(" ")}`).not.toMatch(/next phase|next update|Trade request:/);
  });

  it("sell half: the card is worked out from the wallet's real balance", async () => {
    const h = await setup({ balances: [{ mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", amountRaw: 400_000_000_000n, decimals: 5, frozenRaw: 0n }] });
    const asked = await invoke(h.skill, intentRequest("SellIntent", { portion: matched("half", "HALF"), token: matched("bonk", "bonk") }));
    const reply = await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toContain("I've sent it to your phone for approval. Nothing is sold until you approve it in your wallet.");
    expect(h.sent[0]?.text).toContain("<b>Sell BONK</b>");
    expect(h.sent[0]?.text).toContain("You pay: <b>2,000,000 BONK</b>");
  });

  it("a high-risk token asked for by voice still needs the 'I understand' tap on the phone", async () => {
    const h = await setup();
    const asked = await invoke(h.skill, intentRequest("BuyIntent", { amount: "5", currency: matched("dollars", "USD"), token: matched("rug x", "rugx", "rugx") }));
    await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    const card = h.sent[0]!;
    expect(card.text).toContain("HIGH RISK TOKEN");
    expect(buttonsOf(card).map((b) => b.text)).toEqual(["⚠️ I understand the risk", "Cancel"]);
    expect(buttonsOf(card).every((b) => b.url === undefined)).toBe(true);
  });

  it("with no wallet connected, the connect link is sent and Alexa says so", async () => {
    const h = await setup({ wallet: "none" });
    const asked = await invoke(h.skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toBe("You need to connect a wallet first. I've sent a link to your Telegram. Nothing was bought. Anything else?");
    expect(h.sent[0]?.text).toContain("🎙 <i>You asked Alexa to buy</i>");
    expect(h.sent[0]?.text).toContain("connect your wallet first");
    expect(buttonsOf(h.sent[0]).map((b) => b.text)).toEqual(["Open in Phantom", "Open in Solflare"]);
    expect(h.calls.orders).toEqual([]);
  });

  it("a trade the limits refuse is explained on the phone, and Alexa says nothing was bought", async () => {
    const h = await setup({ limits: { maxTradeUsd: 1 } });
    const asked = await invoke(h.skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toBe("I couldn't prepare that trade, and I've sent the reason to your Telegram. Nothing was bought. Anything else?");
    expect(h.sent[0]?.text).toContain("above this bot's limit of $1.00 per trade");
    expect(buttonsOf(h.sent[0])).toEqual([]);
  });

  it("when the server cannot serve the approval page, Alexa says trading is off", async () => {
    const h = await setup({ noPublicUrl: true });
    const asked = await invoke(h.skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(h.skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toContain("Trading isn't switched on for this bot yet, so nothing was bought.");
    expect(h.sent[0]?.text).toContain("Buying and selling aren't switched on");
  });

  it("no still cancels, and nothing reaches the phone", async () => {
    const h = await setup();
    const asked = await invoke(h.skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(h.skill, intentRequest("AMAZON.NoIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toContain("Okay, cancelled. Nothing was sent.");
    expect(h.sent).toEqual([]);
  });

  it("a voice order maps onto a trade request unit for unit", () => {
    expect(tradeRequestFromVoice({ side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "INR" })).toEqual({ side: "buy", token: "bonk", amount: 500, unit: "INR" });
    expect(tradeRequestFromVoice({ side: "sell", tokenSpoken: "wif", tokenDisplay: "WIF", tokenQuery: "wif", amount: 100, unit: "PERCENT" })).toEqual({ side: "sell", token: "wif", amount: 100, unit: "PERCENT" });
  });
});

describe("Alexa: portfolio and wallet", () => {
  it("what's in my wallet: the total and the three biggest holdings aloud, the full list on Telegram", async () => {
    const h = await setup();
    const reply = await invoke(h.skill, intentRequest("PortfolioIntent"));
    expect(reply.text).toMatch(/^Your wallet holds about [\d.]+ (thousand|million|billion) dollars\. Biggest holdings: SOL, .+ dollars; .+; and .+\. The full list is on your Telegram\./);
    expect(reply.text).not.toMatch(EMOJI_RE);
    expect(reply.text).not.toMatch(ADDRESS_RE);
    expect(reply.text).not.toMatch(/[$%]/);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.text).toMatch(/^🎙 <i>You asked Alexa about your portfolio<\/i>\n\n💼 <b>Your portfolio<\/b>/);
    expect(h.sent[0]?.text).toContain("Total value:");
  });

  it("keeps the spoken portfolio short and made only of sayable words", () => {
    const spoken = voicePortfolio({ totalUsd: 1234.56, count: 12, top: [{ name: "SOL", valueUsd: 800 }, { name: "BONK", valueUsd: 300.4 }, { name: "🦎🦎", valueUsd: 100 }] });
    expect(spoken).toBe("Your wallet holds about 1200 dollars. Biggest holdings: SOL, 800 dollars; and BONK, 300 dollars.");
    expect(wordCount(spoken)).toBeLessThanOrEqual(VOICE_WORD_LIMIT);
    expect(voicePortfolio({ totalUsd: null, count: 1, top: [{ name: "WIF", valueUsd: null }] })).toBe("I couldn't put a total value on your wallet. Biggest holding: WIF.");
    expect(voicePortfolio({ totalUsd: 0.4, count: 0, top: [] })).toBe("Your wallet holds less than a dollar.");
  });

  it("with no wallet, the portfolio request sends the connect link", async () => {
    const h = await setup({ wallet: "none" });
    const reply = await invoke(h.skill, intentRequest("PortfolioIntent"));
    expect(reply.text).toContain("You haven't connected a wallet yet. I've sent a link to your Telegram.");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.sent[0]?.text).toContain("To show your portfolio I need to know which wallet is yours.");
    expect(buttonsOf(h.sent[0])).toHaveLength(2);
  });

  it("connect my wallet: the link goes to the phone, because only the wallet app can connect", async () => {
    const h = await setup({ wallet: "none" });
    const reply = await invoke(h.skill, intentRequest("ConnectWalletIntent"));
    expect(reply.text).toBe("I've sent a link to your Telegram. Open it on your phone to connect your wallet. I never see your keys. Anything else?");
    expect(h.sent[0]?.text).toContain("🎙 <i>You asked Alexa to connect your wallet</i>");
    expect(buttonsOf(h.sent[0]).map((b) => b.text)).toEqual(["Open in Phantom", "Open in Solflare"]);
    expect(h.connector?.describe(tokenInLink(buttonsOf(h.sent[0])[0]?.url))).not.toBeNull();
  });

  it("the same sentences filed under a question intent reach the same handlers", async () => {
    const h = await setup({ wallet: "none" });
    const connect = await invoke(h.skill, intentRequest("QuestionCanIntent", { query: "you connect my wallet" }));
    expect(connect.text).toContain("Open it on your phone to connect your wallet.");
    const portfolio = await invoke(h.skill, intentRequest("QuestionWhatsIntent", { query: "in my wallet" }));
    expect(portfolio.text).toContain("You haven't connected a wallet yet.");
  });

  it("portfolio and wallet need a linked Telegram first", async () => {
    const h = await setup({ linked: false });
    expect((await invoke(h.skill, intentRequest("PortfolioIntent"))).text).toContain("link your Telegram first");
    expect((await invoke(h.skill, intentRequest("ConnectWalletIntent"))).text).toContain("link your Telegram first");
    expect(h.sent).toEqual([]);
  });
});
