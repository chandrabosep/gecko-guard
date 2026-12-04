import { describe, expect, it, vi } from "vitest";
import type { PhoneNotifier, PhoneReport } from "../src/alexa/phone.js";
import { createAlexaSkill, type AlexaSkillDeps } from "../src/alexa/skill.js";
import { VOICE_WORD_LIMIT, wordCount, type VoiceTrade } from "../src/alexa/voice.js";
import { DATA_FOOTER } from "../src/bot/messages.js";
import { createTelegramNotifier } from "../src/bot/notifier.js";
import { CoinGeckoError } from "../src/coingecko/client.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { templateExplanation } from "../src/llm/explain.js";
import { assessRisk } from "../src/risk/engine.js";
import { GeckoGuard, tokenLabel, type Assessed, type LookupResult, type TokenCheck } from "../src/service.js";
import type { TokenFacts } from "../src/types.js";
import { intentRequest, invoke, launchRequest, matched, sessionEndedRequest, TEST_SKILL_ID, TEST_USER_ID, unmatched, type SlotSpec } from "./helpers/alexa.js";
import { healthyFacts } from "./helpers/facts.js";
import { createReplayStack, MINTS } from "./helpers/replay.js";

/**
 * The skill's handlers, driven with synthetic request envelopes through
 * `skill.invoke` (no HTTP, so no signature check; see server.test.ts for that).
 */

const CHAT_ID = 7;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const ADDRESS_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/;
const BONK = matched("bonk", "BONK");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function assessed(overrides: Partial<TokenFacts> = {}): Assessed {
  const facts = healthyFacts({ name: "Bonk", symbol: "BONK", ...overrides });
  return { facts, report: assessRisk(facts) };
}

function found(overrides: Partial<TokenFacts> = {}, query: string | null = "bonk"): LookupResult {
  return { kind: "assessed", assessed: assessed(overrides), query, ranked: [], otherChainCount: 0, notes: [] };
}

/** A guard whose lookup returns whatever the test says, after an optional delay. */
function fakeGuard(lookup: (query: string) => Promise<LookupResult>) {
  const queries: string[] = [];
  return {
    queries,
    lookup: async (query: string) => {
      queries.push(query);
      return lookup(query);
    },
    explain: async (a: Assessed): Promise<TokenCheck> => ({
      ...a,
      explanation: { text: templateExplanation({ tokenLabel: tokenLabel(a.facts), report: a.report }), source: "template" },
    }),
  };
}

function fakePhone() {
  const reports: Array<{ chatId: number; report: PhoneReport }> = [];
  const notFound: Array<{ chatId: number; query: string }> = [];
  const problems: Array<{ chatId: number; token: string; err: unknown }> = [];
  const trades: Array<{ chatId: number; trade: VoiceTrade }> = [];
  const phone: PhoneNotifier = {
    sendReport: async (chatId, report) => void reports.push({ chatId, report }),
    sendNotFound: async (chatId, query) => void notFound.push({ chatId, query }),
    sendProblem: async (chatId, token, err) => void problems.push({ chatId, token, err }),
    sendTradeProposal: async (chatId, trade) => void trades.push({ chatId, trade }),
  };
  return { phone, reports, notFound, problems, trades };
}

async function setup(options: { linked?: boolean; lookup?: (query: string) => Promise<LookupResult>; deps?: Partial<AlexaSkillDeps> } = {}) {
  const store = new MemoryLinkStore();
  if (options.linked) await store.link({ alexaUserId: TEST_USER_ID, chatId: CHAT_ID, linkedAt: "2026-12-04T16:00:00.000Z" });
  const linker = new AccountLinker(store, { generate: () => "481516" });
  const guard = fakeGuard(options.lookup ?? (async () => found()));
  const phone = fakePhone();
  const skill = createAlexaSkill({ guard, linker, phone: phone.phone, botUsername: "gecko_guard_test_bot", ...options.deps });
  return { skill, guard, linker, store, ...phone };
}

describe("launch, help and housekeeping", () => {
  it("LaunchRequest welcomes, suggests linking when unlinked, and keeps listening", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, launchRequest());
    expect(reply.text).toContain("Welcome to Gecko Guard.");
    expect(reply.text).toContain("is BONK safe?");
    expect(reply.text).toContain("say: link my telegram");
    expect(reply.ended).toBe(false);
    expect(reply.reprompt).not.toBe("");
  });

  it("LaunchRequest does not nag a linked user about linking", async () => {
    const { skill } = await setup({ linked: true });
    const reply = await invoke(skill, launchRequest());
    expect(reply.text).toContain("Welcome to Gecko Guard.");
    expect(reply.text).not.toContain("link my telegram");
  });

  it("help says what the skill does, where the data comes from, and that it is not advice", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("AMAZON.HelpIntent"));
    expect(reply.text).toContain("CoinGecko API");
    expect(reply.text).toContain("not financial advice");
    expect(reply.text).toContain("link my telegram");
    expect(reply.ended).toBe(false);
  });

  it.each(["AMAZON.StopIntent", "AMAZON.CancelIntent", "AMAZON.NavigateHomeIntent"])("%s says goodbye and closes the session", async (intent) => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest(intent, {}, { attributes: { pendingTrade: { side: "buy" } } }));
    expect(reply.text).toBe("Goodbye.");
    expect(reply.ended).toBe(true);
    expect(reply.attributes).toEqual({});
  });

  it("fallback explains what to say and keeps listening", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("AMAZON.FallbackIntent"));
    expect(reply.text).toContain("I didn't catch that");
    expect(reply.ended).toBe(false);
  });

  it("an intent with no handler gets the same guidance instead of an error", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("SomeIntentAddedLater"));
    expect(reply.text).toContain("I didn't catch that");
  });

  it("SessionEndedRequest is answered with an empty response", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, sessionEndedRequest());
    expect(reply.envelope.response.outputSpeech).toBeUndefined();
    expect(reply.envelope.response.reprompt).toBeUndefined();
  });

  it("portfolio is coming soon", async () => {
    const { skill } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("PortfolioIntent"));
    expect(reply.text).toContain("Your portfolio is coming soon.");
  });

  it("refuses a request addressed to a different skill", async () => {
    const { skill } = await setup({ deps: { skillId: TEST_SKILL_ID } });
    expect((await invoke(skill, launchRequest())).text).toContain("Welcome");
    await expect(skill.invoke(launchRequest({ skillId: "amzn1.ask.skill.someone-elses" }))).rejects.toThrow(/Skill ID verification failed/i);
  });

  it("a handler that throws produces an apology, not a broken response", async () => {
    const { skill } = await setup({
      linked: true,
      deps: {
        phone: { ...fakePhone().phone, sendTradeProposal: () => {
          throw new Error("boom");
        } },
      },
    });
    const pending = { pendingTrade: { side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "INR" } };
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: pending }));
    expect(reply.text).toBe("Sorry, something went wrong on my side. Please try again.");
    expect(reply.ended).toBe(true);
  });
});

describe("AskTokenIntent", () => {
  it("answers verdict first and tells an unlinked user how to get the full report", async () => {
    const { skill, guard, reports } = await setup();
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toMatch(/^Bonk looks low risk\. /);
    expect(reply.text).toMatch(/For the full report on your phone, say: link my telegram\.$/);
    expect(guard.queries).toEqual(["bonk"]);
    expect(reports).toEqual([]);
  });

  it("when linked, sends the full report to Telegram and only then says it was sent", async () => {
    const { skill, reports } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toMatch(/^Bonk looks low risk\. /);
    expect(reply.text).toMatch(/I've sent the full report to your Telegram\.$/);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.chatId).toBe(CHAT_ID);
    expect(reports[0]?.report.check.explanation.source).toBe("template");
    expect(reports[0]?.report.check.facts.symbol).toBe("BONK");
  });

  it("a one-shot request closes the session; inside a conversation it asks what is next", async () => {
    const { skill } = await setup({ linked: true });
    const oneShot = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(oneShot.ended).toBe(true);
    const inConversation = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: false }));
    expect(inConversation.ended).toBe(false);
    expect(inConversation.text).toMatch(/Anything else\?$/);
  });

  it("the spoken verdict is short, with no emoji, address, symbols or markup", async () => {
    for (const facts of [{}, { liquidityUsd: 84.82, holderCount: 43, top10HolderPct: 99.99 }, { name: "🚀 Moon <b>100x</b>", symbol: "MOON" }]) {
      const { skill } = await setup({ linked: true, lookup: async () => found(facts) });
      const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
      const verdict = reply.text.replace(/ I've sent the full report to your Telegram\.$/, "");
      expect(verdict).not.toBe(reply.text);
      expect(wordCount(verdict)).toBeLessThanOrEqual(VOICE_WORD_LIMIT);
      expect(reply.text).not.toMatch(EMOJI_RE);
      expect(reply.text).not.toMatch(ADDRESS_RE);
      expect(reply.text).not.toMatch(/[$%*_#]/);
      // Only the SDK's own <speak> wrapper: we add no markup to a verdict.
      expect(reply.ssml).not.toMatch(/</);
    }
  });

  it("uses our canonical ticker when Alexa matched one, however it was said", async () => {
    const { skill, guard } = await setup();
    await invoke(skill, intentRequest("AskTokenIntent", { token: matched("dog wif hat", "WIF", "dogwifhat") }));
    expect(guard.queries).toEqual(["wif"]);
  });

  it("tries the words as heard when Alexa matched nothing, then the same words joined", async () => {
    const { skill, guard } = await setup({
      lookup: async (query) => (query === "moodeng" ? found({ name: "Moo Deng", symbol: "MOODENG" }, "moodeng") : { kind: "not_found", query, otherChainCount: 0, notes: [] }),
    });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("moo deng") }));
    expect(guard.queries).toEqual(["moo deng", "moodeng"]);
    expect(reply.text).toMatch(/^Moo Deng looks low risk\./);
  });

  it("says so when nothing is found, without inventing a verdict", async () => {
    const { skill, reports } = await setup({ linked: true, lookup: async (query) => ({ kind: "not_found", query, otherChainCount: 0, notes: [] }) });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("zzzz") }));
    expect(reply.text).toContain("I couldn't find a Solana token called zzzz.");
    expect(reply.text).not.toMatch(/looks (low|medium|high) risk/);
    expect(reports).toEqual([]);
  });

  it("asks which token when the slot is empty or unusable", async () => {
    const { skill, guard } = await setup();
    const empties: Array<Record<string, SlotSpec>> = [{}, { token: "?" }, { token: unmatched("  ") }];
    for (const slots of empties) {
      const reply = await invoke(skill, intentRequest("AskTokenIntent", slots));
      expect(reply.text).toContain("Which token should I check?");
      expect(reply.ended).toBe(false);
    }
    expect(guard.queries).toEqual([]);
  });

  it("explains a data-source problem in plain words", async () => {
    const { skill } = await setup({
      lookup: async () => {
        throw new CoinGeckoError("429 too many requests", "rate_limit", 429);
      },
    });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    expect(reply.text).toContain("I'm getting a lot of requests right now.");
    expect(reply.text).not.toContain("429");
  });

  it("says the report is on its way, not sent, while Telegram has not confirmed", async () => {
    const base = fakePhone();
    const { skill } = await setup({
      linked: true,
      deps: { deliveryGraceMs: 15, phone: { ...base.phone, sendReport: () => sleep(200) } },
    });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toMatch(/The full report is on its way to your Telegram\.$/);
    expect(reply.text).not.toContain("I've sent");
  });

  it("admits it when the report could not be sent", async () => {
    const base = fakePhone();
    const { skill } = await setup({
      linked: true,
      deps: {
        phone: { ...base.phone, sendReport: async () => {
          throw new Error("403: bot was blocked by the user");
        } },
      },
    });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toMatch(/^Bonk looks low risk\./);
    expect(reply.text).toMatch(/I couldn't send the report to your Telegram just now\.$/);
    expect(reply.text).not.toContain("403");
  });
});

describe("voice deadline", () => {
  it("linked: answers with a short fallback at the deadline, then finishes the report on Telegram", async () => {
    const { skill, reports } = await setup({
      linked: true,
      deps: { deadlineMs: 40 },
      lookup: async () => {
        await sleep(400);
        return found();
      },
    });
    const started = Date.now();
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    const elapsed = Date.now() - started;

    // Answered at the deadline, well before the lookup finished.
    expect(elapsed).toBeLessThan(300);
    expect(reply.text).toBe("Checking bonk is taking longer than usual. I'll send the full report to your Telegram as soon as it's ready.");
    expect(reply.text).not.toMatch(/looks (low|medium|high) risk/);
    expect(reports).toEqual([]);

    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 2_000 });
    expect(reports[0]?.chatId).toBe(CHAT_ID);
    expect(reports[0]?.report.check.report.verdict).toBe("green");
  });

  it("unlinked: asks the user to try again and sends nothing anywhere", async () => {
    const { skill, reports, notFound, problems } = await setup({
      deps: { deadlineMs: 30 },
      lookup: async () => {
        await sleep(100);
        return found();
      },
    });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toBe("Checking bonk is taking longer than usual. Please ask me again in a moment.");
    await sleep(130);
    expect([reports, notFound, problems]).toEqual([[], [], []]);
  });

  it("a late 'not found' is reported on Telegram", async () => {
    const { skill, notFound } = await setup({
      linked: true,
      deps: { deadlineMs: 30 },
      lookup: async (query) => {
        await sleep(80);
        return { kind: "not_found", query, otherChainCount: 0, notes: [] };
      },
    });
    await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("zzzz") }));
    await vi.waitFor(() => expect(notFound).toEqual([{ chatId: CHAT_ID, query: "zzzz" }]), { timeout: 2_000 });
  });

  it("a late failure is reported on Telegram, and never becomes an unhandled rejection", async () => {
    const { skill, problems } = await setup({
      linked: true,
      deps: { deadlineMs: 30 },
      lookup: async () => {
        await sleep(80);
        throw new CoinGeckoError("timed out", "timeout");
      },
    });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    expect(reply.text).toContain("taking longer than usual");
    await vi.waitFor(() => expect(problems).toHaveLength(1), { timeout: 2_000 });
    expect(problems[0]).toMatchObject({ chatId: CHAT_ID, token: "BONK" });
  });

  it("uses a 6.5 second deadline unless told otherwise", async () => {
    const { VOICE_DEADLINE_MS } = await import("../src/alexa/skill.js");
    expect(VOICE_DEADLINE_MS).toBe(6_500);
    expect(VOICE_DEADLINE_MS).toBeLessThan(8_000);
  });
});

describe("linking", () => {
  it("speaks a six-digit code digit by digit, twice, and shows it on a card", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    expect(reply.ssml.match(/<say-as interpret-as="digits">481516<\/say-as>/g)).toHaveLength(2);
    expect(reply.text).toContain("send: slash link, then the code 481516.");
    expect(reply.text).toContain("It works once, for 10 minutes.");
    expect(reply.card?.content).toContain("/link 481516");
    expect(reply.card?.content).toContain("@gecko_guard_test_bot");
    expect(reply.ended).toBe(true);
  });

  it("the spoken code links the account once it is sent to the bot", async () => {
    const { skill, linker } = await setup();
    await invoke(skill, intentRequest("LinkAccountIntent"));
    expect(await linker.redeemCode("481516", CHAT_ID)).toEqual({ ok: true });
    expect(await linker.chatFor(TEST_USER_ID)).toBe(CHAT_ID);
  });

  it("tells an already linked user so, and still offers a code to move the link", async () => {
    const { skill } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("LinkAccountIntent"));
    expect(reply.text).toMatch(/^Your Telegram is already linked\./);
    expect(reply.text).toContain("481516");
  });

  it("stops handing out codes after too many requests", async () => {
    const { skill } = await setup();
    for (let i = 0; i < 5; i++) await invoke(skill, intentRequest("LinkAccountIntent"));
    const reply = await invoke(skill, intentRequest("LinkAccountIntent"));
    expect(reply.text).toContain("You've asked for a lot of codes.");
    expect(reply.ssml).not.toContain("say-as");
  });
});

describe("buy and sell by voice", () => {
  const buySlots = { amount: "500", currency: matched("rupees", "INR"), token: BONK };

  it("an unlinked user is asked to link first, and nothing is stored", async () => {
    const { skill, trades } = await setup();
    const reply = await invoke(skill, intentRequest("BuyIntent", buySlots));
    expect(reply.text).toBe("To buy or sell by voice, link your Telegram first. Say: link my telegram.");
    expect(reply.attributes).toEqual({});
    expect(trades).toEqual([]);
  });

  it("reads the order back and waits for a yes; nothing is sent yet", async () => {
    const { skill, trades } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("BuyIntent", buySlots));
    expect(reply.text).toBe("You want to buy 500 rupees of bonk. Should I send it to your phone for approval?");
    expect(reply.ended).toBe(false);
    expect(reply.reprompt).toContain("Say yes to send it to your phone, or no to cancel.");
    expect(reply.attributes).toEqual({
      pendingTrade: { side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "INR" },
    });
    expect(trades).toEqual([]);
  });

  it("yes sends the request to Telegram and says nothing was bought", async () => {
    const { skill, trades, guard } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(trades).toEqual([{ chatId: CHAT_ID, trade: { side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "INR" } }]);
    expect(reply.text).toContain("I've sent it to your Telegram.");
    expect(reply.text).toContain("nothing has been bought");
    expect(reply.attributes).toEqual({});
    // Voice never touches the trading path: no lookup, no execution, just the message.
    expect(guard.queries).toEqual([]);
  });

  it("a second yes does not send it again", async () => {
    const { skill, trades } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("BuyIntent", buySlots));
    const first = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    const second = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: first.attributes }));
    expect(trades).toHaveLength(1);
    expect(second.text).toContain("There's nothing waiting for a yes or no.");
  });

  it("no cancels and sends nothing", async () => {
    const { skill, trades } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(skill, intentRequest("AMAZON.NoIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toContain("Okay, cancelled. Nothing was sent.");
    expect(reply.attributes).toEqual({});
    expect(trades).toEqual([]);
  });

  it("yes with nothing pending sends nothing", async () => {
    const { skill, trades } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent"));
    expect(reply.text).toContain("There's nothing waiting for a yes or no.");
    expect(trades).toEqual([]);
  });

  it("if the chat was unlinked before the yes, nothing is sent", async () => {
    const { skill, trades, store } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("BuyIntent", buySlots));
    await store.unlinkChat(CHAT_ID);
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toContain("link your Telegram first");
    expect(trades).toEqual([]);
  });

  it("says so when Telegram cannot be reached", async () => {
    const base = fakePhone();
    const { skill } = await setup({
      linked: true,
      deps: { phone: { ...base.phone, sendTradeProposal: async () => {
        throw new Error("network down");
      } } },
    });
    const asked = await invoke(skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toContain("I couldn't reach your Telegram just now, so nothing was sent and nothing was bought.");
  });

  it.each<[string, Record<string, SlotSpec>, string]>([
    ["dollars", { amount: "20", currency: matched("bucks", "USD", "dollars"), token: BONK }, "You want to buy 20 dollars of bonk."],
    ["SOL", { amount: "1.5", currency: matched("sol", "SOL"), token: BONK }, "You want to buy 1.5 SOL of bonk."],
    ["USDC", { amount: "25", currency: matched("u. s. d. c.", "USDC", "usdc"), token: BONK }, "You want to buy 25 U S D C of bonk."],
    ["token units", { amount: "1000", token: BONK }, "You want to buy 1000 bonk."],
  ])("buy in %s", async (_name, slots, expected) => {
    const { skill } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("BuyIntent", slots));
    expect(reply.text).toContain(expected);
  });

  it("sell reads back amounts and portions", async () => {
    const { skill, trades } = await setup({ linked: true });
    const byAmount = await invoke(skill, intentRequest("SellIntent", { amount: "500", currency: matched("rupees", "INR"), token: BONK }));
    expect(byAmount.text).toBe("You want to sell 500 rupees of bonk. Should I send it to your phone for approval?");

    const half = await invoke(skill, intentRequest("SellIntent", { portion: matched("half", "HALF"), token: BONK }));
    expect(half.text).toContain("You want to sell half of your bonk.");
    const all = await invoke(skill, intentRequest("SellIntent", { portion: matched("all", "ALL"), token: BONK }));
    expect(all.text).toContain("You want to sell all of your bonk.");

    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: all.attributes }));
    expect(trades[0]?.trade).toMatchObject({ side: "sell", amount: 100, unit: "PERCENT" });
    expect(reply.text).toContain("nothing has been sold");
  });

  it("asks again instead of guessing when the amount, token or currency is missing or unclear", async () => {
    const { skill, trades } = await setup({ linked: true });
    const cases: Array<[Record<string, SlotSpec>, string]> = [
      [{ token: BONK }, "How much bonk do you want to buy?"],
      [{ amount: "?", token: BONK }, "How much bonk do you want to buy?"],
      [{ amount: "0", currency: matched("rupees", "INR"), token: BONK }, "How much bonk do you want to buy?"],
      [{ amount: "500", currency: matched("rupees", "INR") }, "Which token do you want to buy?"],
      [{ amount: "500", currency: unmatched("euros"), token: BONK }, "I can take amounts in rupees, dollars, U S D C or SOL."],
      [{ amount: "5000000000", currency: matched("rupees", "INR"), token: BONK }, "That amount is too large for me."],
    ];
    for (const [slots, expected] of cases) {
      const reply = await invoke(skill, intentRequest("BuyIntent", slots));
      expect(reply.text).toContain(expected);
      expect(reply.attributes).toEqual({});
      expect(reply.ended).toBe(false);
    }
    const sell = await invoke(skill, intentRequest("SellIntent", { token: BONK }));
    expect(sell.text).toContain("How much bonk do you want to sell?");
    expect(trades).toEqual([]);
  });
});

describe("on recorded CoinGecko data, through the real Telegram notifier", () => {
  interface Sent {
    chatId: number;
    text: string;
    options: Record<string, unknown>;
  }

  async function replaySetup() {
    const stack = createReplayStack();
    const guard = new GeckoGuard({ client: stack.client, resolver: stack.resolver, llm: null, now: stack.now });
    const store = new MemoryLinkStore();
    await store.link({ alexaUserId: TEST_USER_ID, chatId: CHAT_ID, linkedAt: "2026-12-04T16:00:00.000Z" });
    const sent: Sent[] = [];
    const phone = createTelegramNotifier({
      sendMessage: (async (chatId: number, text: string, options: Record<string, unknown>) => {
        sent.push({ chatId, text, options });
        return { message_id: sent.length };
      }) as never,
    });
    const skill = createAlexaSkill({ guard, linker: new AccountLinker(store), phone });
    return { skill, sent, stack };
  }

  it("PEPE: says how many tokens share the name, describes the most established one, and sends the card plus the ranked list", async () => {
    const { skill, sent, stack } = await replaySetup();
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("pepe", "PEPE") }, { newSession: true }));

    expect(reply.text).toMatch(/^\d+ Solana tokens are called pepe\. The most established one, Pepe on SOL, looks medium risk\. /);
    expect(reply.text).toMatch(/I've sent the full report and the ranked list to your Telegram\.$/);
    expect(reply.text).not.toMatch(EMOJI_RE);
    expect(reply.text).not.toMatch(ADDRESS_RE);
    const verdict = reply.text.replace(/ I've sent the full report and the ranked list to your Telegram\.$/, "");
    expect(wordCount(verdict)).toBeLessThanOrEqual(VOICE_WORD_LIMIT);

    expect(sent).toHaveLength(2);
    const [card, list] = sent;
    expect(card?.chatId).toBe(CHAT_ID);
    expect(card?.text).toMatch(/^🎙 <i>You asked Alexa about pepe<\/i>\n\n🟡 <b>Pepe on SOL \(PEPE\)<\/b> · Be careful/);
    expect(card?.text).toContain(`<code>${MINTS.pepeTop}</code>`);
    expect(card?.text.endsWith(DATA_FOOTER)).toBe(true);
    expect(card?.options["parse_mode"]).toBe("HTML");
    expect(list?.text).toContain('Solana tokens called "pepe"');
    expect(list?.text).toContain(`<code>${MINTS.pepeMintable}</code>`);
    expect(list?.text).toContain("creator can create unlimited tokens");
    for (const message of sent) expect(message.text.length).toBeLessThan(4096);

    // The count Alexa speaks is the count on the card (others + the one picked).
    const spoken = Number(/^(\d+) Solana tokens/.exec(reply.text)?.[1]);
    const others = Number(/(\d+) other Solana tokens also use the name/.exec(card?.text ?? "")?.[1]);
    expect(spoken).toBe(others + 1);
    expect(stack.replay.misses).toEqual([]);
  });

  it("a trade request arrives as a Telegram message that says nothing was bought and approval comes later", async () => {
    const { skill, sent } = await replaySetup();
    const asked = await invoke(skill, intentRequest("BuyIntent", { amount: "500", currency: matched("rupees", "INR"), token: matched("bonk", "BONK") }));
    await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));

    expect(sent).toHaveLength(1);
    const text = sent[0]?.text ?? "";
    expect(text).toContain("<b>Trade request: Buy ₹500 of BONK</b>");
    expect(text).toContain("Nothing has been bought.");
    expect(text).toContain("Approving a trade with your wallet arrives in the next phase.");
    const markup = sent[0]?.options["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    expect(markup.inline_keyboard.flat()).toEqual([{ text: "Check BONK first", callback_data: "q:bonk" }]);
  });
});
