import { describe, expect, it, vi } from "vitest";
import { AgentError, type AgentAnswer, type AskOptions } from "../src/agent/agent.js";
import type { PhoneAnswer, PhoneNotifier } from "../src/alexa/phone.js";
import { buildQuestion, QUESTION_CARRIERS, reportTokenFromSpeech, routeQuestion, slotLooksLikeQuestion, SPOKEN_ANSWER_MAX_WORDS, toSpeech } from "../src/alexa/questions.js";
import { createAlexaSkill, QUESTION_CONTINUE_MS, type AlexaSkillDeps } from "../src/alexa/skill.js";
import { isGenericReportPhrase } from "../src/alexa/slots.js";
import { wordCount } from "../src/alexa/voice.js";
import { createTelegramNotifier } from "../src/bot/notifier.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { templateExplanation } from "../src/llm/explain.js";
import type { Logger } from "../src/logger.js";
import { assessRisk } from "../src/risk/engine.js";
import { tokenLabel, type Assessed, type LookupResult, type TokenCheck } from "../src/service.js";
import { intentRequest, invoke, matched, TEST_USER_ID, unmatched } from "./helpers/alexa.js";
import { healthyFacts } from "./helpers/facts.js";

/**
 * Free-form questions by voice: the catch-all intents, putting the carrier
 * word back, handing fixed-intent sentences to their owners, the agent inside
 * the voice deadline, and the answer that arrives in Telegram when it is late.
 */

const CHAT_ID = 7;
const SPEAKABLE_RE = /^[A-Za-z0-9 .,:;!?'()-]*$/;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const BONK: Assessed = (() => {
  const facts = healthyFacts({ name: "Bonk", symbol: "BONK" });
  return { facts, report: assessRisk(facts) };
})();

function answerOf(text: string, extra: Partial<AgentAnswer> = {}): AgentAnswer {
  return {
    text,
    source: "agent",
    toolsUsed: [],
    toolCalls: 0,
    checked: [],
    guardRetries: 0,
    model: "test-model",
    usage: { requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ms: 1,
    ...extra,
  };
}

/** An agent that answers however the test says and remembers what it was asked. */
function fakeAgent(reply: (options: AskOptions) => Promise<AgentAnswer> = async () => answerOf("Here is an answer.")) {
  const asked: AskOptions[] = [];
  return {
    asked,
    ask: async (options: AskOptions) => {
      asked.push(options);
      return reply(options);
    },
  };
}

interface SetupOptions {
  linked?: boolean;
  agent?: ReturnType<typeof fakeAgent> | null;
  deps?: Partial<AlexaSkillDeps>;
  lookup?: (query: string) => Promise<LookupResult>;
}

async function setup(options: SetupOptions = {}) {
  const store = new MemoryLinkStore();
  if (options.linked) await store.link({ alexaUserId: TEST_USER_ID, chatId: CHAT_ID, linkedAt: "2026-12-04T16:00:00.000Z" });
  const linker = new AccountLinker(store, { generate: () => "481516" });
  const queries: string[] = [];
  const guard = {
    lookup: async (query: string): Promise<LookupResult> => {
      queries.push(query);
      if (options.lookup) return options.lookup(query);
      return { kind: "assessed", assessed: BONK, query, ranked: [], otherChainCount: 0, notes: [] };
    },
    explain: async (a: Assessed): Promise<TokenCheck> => ({
      ...a,
      explanation: { text: templateExplanation({ tokenLabel: tokenLabel(a.facts), report: a.report }), source: "template" },
    }),
  };
  const answers: Array<{ chatId: number; question: string; answer: PhoneAnswer | null }> = [];
  const reports: number[] = [];
  const trades: unknown[] = [];
  const phone: PhoneNotifier = {
    sendReport: async (chatId) => void reports.push(chatId),
    sendNotFound: async () => undefined,
    sendProblem: async () => undefined,
    sendAnswer: async (chatId, question, answer) => void answers.push({ chatId, question, answer }),
    sendTradeProposal: async (_chatId, trade) => void trades.push(trade),
  };
  const agent = options.agent === undefined ? fakeAgent() : options.agent;
  const skill = createAlexaSkill({ guard, linker, phone, agent, botUsername: "gecko_guard_test_bot", exampleTokens: () => ["Bonk", "Jupiter", "Popcat"], random: () => 0, ...options.deps });
  return { skill, agent, queries, answers, reports, trades, linker };
}

const question = (intent: string, query: string, options: Parameters<typeof intentRequest>[2] = {}) => intentRequest(intent, { query }, options);

describe("putting the question back together", () => {
  it("prepends the carrier phrase the intent stands for", () => {
    expect(buildQuestion("QuestionWhyIntent", "did grass pump")).toBe("why did grass pump");
    expect(buildQuestion("QuestionWhatsIntent", "trending on solana today")).toBe("what's trending on solana today");
    expect(buildQuestion("QuestionCompareIntent", "bonk and wif")).toBe("compare bonk and wif");
    expect(buildQuestion("QuestionTellMeIntent", "what a rug pull is")).toBe("tell me what a rug pull is");
    expect(buildQuestion("QuestionIsIntent", "  now   a good time  ")).toBe("is now a good time");
  });

  it("the plain QuestionIntent passes the query through", () => {
    expect(QUESTION_CARRIERS["QuestionIntent"]).toBe("");
    expect(buildQuestion("QuestionIntent", "how do wallets work")).toBe("how do wallets work");
  });

  it("returns null when Alexa heard nothing after the carrier", () => {
    expect(buildQuestion("QuestionWhyIntent", undefined)).toBeNull();
    expect(buildQuestion("QuestionWhyIntent", "   ")).toBeNull();
  });

  it("caps the length", () => {
    expect(buildQuestion("QuestionIntent", "a".repeat(2_000))?.length).toBe(300);
  });
});

describe("routing a question", () => {
  it.each([
    ["what's trending on solana today"],
    ["why did grass pump"],
    ["how has jup done this week"],
    ["compare bonk and wif"],
    ["what is a rug pull"],
    ["is now a good time to get into crypto"],
    ["is crypto safe"],
    ["is it safe"],
    ["is my wallet safe"],
    ["what's the weather"],
    ["how do wallets work"],
    ["which is safer bonk or wif"],
  ])("goes to the agent: %s", (text) => {
    expect(routeQuestion(text)).toEqual({ kind: "agent" });
  });

  it.each([
    ["is bonk safe", "bonk"],
    ["is the bonk token safe", "bonk"],
    ["is dog wif hat a scam", "dog wif hat"],
    ["is grass legit", "grass"],
    ["is pengu a good buy", "pengu"],
    ["is it safe to buy jupiter", "jupiter"],
    ["should i buy grass", "grass"],
    ["should i invest in bonk", "bonk"],
    ["can i trust popcat", "popcat"],
    ["how risky is fartcoin", "fartcoin"],
  ])("a plain safety check keeps the deterministic verdict: %s", (text, spoken) => {
    const route = routeQuestion(text);
    expect(route.kind).toBe("check");
    if (route.kind === "check") expect(route.token.spoken).toBe(spoken);
  });

  it.each([
    ["can you send the report to my telegram", "send_report"],
    ["could you send the grass report to my phone", "send_report"],
    ["can you link my telegram", "link"],
    ["how do i connect my telegram", "link"],
    ["what's the code", "code"],
    ["what was my code", "code"],
    ["what's the pairing code", "code"],
    ["what's in my wallet", "portfolio"],
    ["how is my portfolio", "portfolio"],
    ["what did you say", "repeat"],
    ["can you repeat that", "repeat"],
    ["can you help me", "help"],
    ["what can you do", "help"],
  ])("a sentence that belongs to a fixed intent goes back to it: %s", (text, kind) => {
    expect(routeQuestion(text).kind).toBe(kind);
  });

  it("an order phrased politely is a trade, and a question about buying is not", () => {
    expect(routeQuestion("could you buy 500 dollars of bonk")).toEqual({ kind: "trade", side: "buy" });
    expect(routeQuestion("can you sell half my bonk")).toEqual({ kind: "trade", side: "sell" });
    expect(routeQuestion("will you please buy some wif")).toEqual({ kind: "trade", side: "buy" });
    expect(routeQuestion("is it a good time to buy bonk").kind).toBe("agent");
    expect(routeQuestion("how do i buy crypto safely").kind).toBe("agent");
    expect(routeQuestion("should i buy bonk").kind).toBe("check");
  });
});

describe("a {token} slot that holds a whole question", () => {
  it.each(["trending on solana today", "a rug pull", "liquidity", "the price of bonk this week", "bonk better than wif", "going on with the market", "it"])(
    "is a question: %s",
    (heard) => {
      expect(slotLooksLikeQuestion(heard)).toBe(true);
    },
  );

  it.each(["bonk", "dog wif hat", "the b. o. n. k. coin", "grass token", "moo deng", "zzzcoin", "jupiter"])("is a token name: %s", (heard) => {
    expect(slotLooksLikeQuestion(heard)).toBe(false);
  });
});

describe("making an answer speakable", () => {
  it("turns symbols into words and drops emoji, markup and addresses", () => {
    const spoken = toSpeech("🟡 PEPE: about $129.7K to trade, down 6.2%.\n• Volume: $1.31M\n• Address 6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN");
    expect(spoken).toBe("PEPE: about 130 thousand dollars to trade, down 6.2 percent. Volume: 1.3 million dollars. Address");
    expect(spoken).toMatch(SPEAKABLE_RE);
  });

  it("says small prices as cents, and tiny ones without reading out a row of zeros", () => {
    expect(toSpeech("JUP is $0.22 and BONK is $0.00001198.")).toBe("JUP is 22 cents and BONK is a fraction of a cent.");
    expect(toSpeech("It costs $1.")).toBe("It costs 1 dollar.");
    expect(toSpeech("Worth $2.5 million, a move of +12%.")).toBe("Worth 2.5 million dollars, a move of up 12 percent.");
  });

  it("keeps an answer that is already plain", () => {
    expect(toSpeech("Bonk looks low risk. About 2.5 million dollars is available to trade.")).toBe("Bonk looks low risk. About 2.5 million dollars is available to trade.");
  });

  it("cuts an over-long answer back to whole sentences", () => {
    const long = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} has exactly seven words.`).join(" ");
    const spoken = toSpeech(long);
    expect(wordCount(spoken)).toBeLessThanOrEqual(SPOKEN_ANSWER_MAX_WORDS);
    expect(spoken.endsWith("seven words.")).toBe(true);
    expect(wordCount(toSpeech("word ".repeat(200)))).toBeLessThanOrEqual(SPOKEN_ANSWER_MAX_WORDS);
  });
});

describe("QuestionIntent and the catch-all carriers", () => {
  it("asks the agent the whole question, with the carrier word back in front, on the voice profile", async () => {
    const { skill, agent } = await setup({ agent: fakeAgent(async () => answerOf("Grass rose with the wider market. I can't say why for certain.")) });
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump"));

    expect(agent?.asked).toHaveLength(1);
    expect(agent?.asked[0]).toMatchObject({ text: "why did grass pump", profile: "voice", history: [] });
    expect(agent?.asked[0]?.timeoutMs).toBeGreaterThan(5_000);
    expect(agent?.asked[0]?.timeoutMs).toBeLessThanOrEqual(7_000);
    expect(agent?.asked[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(reply.text).toBe("Grass rose with the wider market. I can't say why for certain. Anything else?");
  });

  it("keeps the session open with a reprompt, in a conversation and on a one-shot request", async () => {
    for (const newSession of [false, true]) {
      const { skill } = await setup();
      const reply = await invoke(skill, question("QuestionWhatsIntent", "trending on solana", { newSession }));
      expect(reply.ended).toBe(false);
      expect(reply.reprompt).not.toBe("");
    }
  });

  it("the plain QuestionIntent works the same way", async () => {
    const { skill, agent } = await setup();
    await invoke(skill, question("QuestionIntent", "how do wallets work"));
    expect(agent?.asked[0]?.text).toBe("how do wallets work");
  });

  it("speaks the answer as words only: no emoji, symbols or addresses", async () => {
    const { skill } = await setup({ agent: fakeAgent(async () => answerOf("🟡 PEPE: about $129.7K to trade, down 6.2%. See 6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN")) });
    const reply = await invoke(skill, question("QuestionHowIntent", "is pepe doing"));
    expect(reply.text).toBe("PEPE: about 130 thousand dollars to trade, down 6.2 percent. See Anything else?");
    expect(reply.text).toMatch(SPEAKABLE_RE);
  });

  it("remembers the exchange in the session, so a follow-up has context, and 'repeat' says it again", async () => {
    const { skill, agent } = await setup({ agent: fakeAgent(async (o) => answerOf(o.text.includes("wif") ? "WIF looks medium risk." : "Bonk looks low risk.")) });
    const first = await invoke(skill, question("QuestionHowIntent", "is the bonk ecosystem looking"));
    expect(first.attributes["turns"]).toEqual([{ user: "how is the bonk ecosystem looking", assistant: "Bonk looks low risk." }]);

    await invoke(skill, question("QuestionWhatIntent", "about wif then", { attributes: first.attributes }));
    expect(agent?.asked[1]?.history).toEqual([{ user: "how is the bonk ecosystem looking", assistant: "Bonk looks low risk." }]);

    const again = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes: first.attributes }));
    expect(again.text).toBe("Bonk looks low risk. Anything else?");
  });

  it("ignores malformed turns in session attributes, which arrive in the request", async () => {
    const { skill, agent } = await setup();
    const attributes = { turns: [{ user: 5, assistant: "x" }, "junk", { user: "q", assistant: "a".repeat(5_000) }, { user: "", assistant: "a" }] };
    await invoke(skill, question("QuestionWhyIntent", "is that", { attributes }));
    expect(agent?.asked[0]?.history).toEqual([{ user: "q", assistant: "a".repeat(300) }]);
  });

  it("notes a token the agent checked, so 'send the report to my telegram' knows which one", async () => {
    const { skill, reports } = await setup({
      linked: true,
      agent: fakeAgent(async () => answerOf("Bonk looks low risk.", { checked: [{ query: "bonk", assessed: BONK, sameNameCount: 1 }], toolsUsed: ["check_token"] })),
    });
    const asked = await invoke(skill, question("QuestionHowIntent", "has bonk done this week"));
    const sent = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
    expect(sent.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    expect(reports).toEqual([CHAT_ID]);
  });

  it("asks what the question is when Alexa heard only the carrier", async () => {
    const { skill, agent } = await setup();
    const reply = await invoke(skill, intentRequest("QuestionWhyIntent", {}));
    expect(reply.text).toContain("What would you like to know?");
    expect(reply.ended).toBe(false);
    expect(agent?.asked).toEqual([]);
  });

  it("without an Anthropic key, says it can only check tokens, and still runs a plain check", async () => {
    const { skill, queries } = await setup({ agent: null });
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump"));
    expect(reply.text).toBe("I can only check tokens right now. Ask me, for example: is Bonk safe?");
    expect(reply.ended).toBe(false);

    const check = await invoke(skill, question("QuestionIsIntent", "bonk safe"));
    expect(check.text).toContain("Bonk looks low risk.");
    expect(queries).toEqual(["bonk"]);
  });
});

describe("the fixed intents still win", () => {
  it("'is bonk safe' filed under a catch-all gets the deterministic verdict, not the agent", async () => {
    const { skill, agent, queries, reports } = await setup({ linked: true });
    const reply = await invoke(skill, question("QuestionIsIntent", "bonk safe"));
    expect(reply.text).toContain("Bonk looks low risk.");
    expect(reply.text).toContain("I've sent the full report to your Telegram.");
    expect(queries).toEqual(["bonk"]);
    expect(reports).toEqual([CHAT_ID]);
    expect(agent?.asked).toEqual([]);
  });

  it("'should i buy grass' is a check, never an order and never advice from the model", async () => {
    const { skill, agent, trades } = await setup({ linked: true });
    const reply = await invoke(skill, question("QuestionShouldIntent", "i buy grass"));
    expect(reply.text).toMatch(/looks (low|medium|high) risk/);
    expect(reply.attributes).not.toHaveProperty("pendingTrade");
    expect(trades).toEqual([]);
    expect(agent?.asked).toEqual([]);
  });

  it("a check whose subject turns out to be no token is handed to the agent with the whole question", async () => {
    const { skill, agent, queries } = await setup({
      agent: fakeAgent(async () => answerOf("The Bonk ecosystem is a group of related tokens.")),
      lookup: async (query) => ({ kind: "not_found", query, otherChainCount: 0, notes: [] }),
    });
    const reply = await invoke(skill, question("QuestionHowIntent", "risky is the bonk ecosystem"));
    expect(queries.length).toBeGreaterThan(0);
    expect(agent?.asked.map((a) => a.text)).toEqual(["how risky is the bonk ecosystem"]);
    expect(reply.text).toBe("The Bonk ecosystem is a group of related tokens. Anything else?");
  });

  it("a trade phrased as a question is not passed to the agent and starts nothing", async () => {
    const { skill, agent, trades } = await setup({ linked: true });
    const reply = await invoke(skill, question("QuestionCouldIntent", "you buy 500 dollars of bonk"));
    expect(reply.text).toBe("I never trade by myself. To send a buy request to your phone, say it as an order with an amount, like: buy $5 of Bonk.");
    expect(reply.attributes).not.toHaveProperty("pendingTrade");
    expect(reply.ended).toBe(false);
    expect(agent?.asked).toEqual([]);
    expect(trades).toEqual([]);

    // The fixed intent, with its spoken confirmation, is the only way to a trade request.
    const order = await invoke(skill, intentRequest("BuyIntent", { amount: "500", currency: matched("dollars", "USD"), token: matched("bonk", "bonk") }));
    expect(order.text).toBe("You want to buy 500 dollars of bonk. Should I send it to your phone for approval?");
    expect(trades).toEqual([]);
  });

  it("'can you send the report to my telegram' sends the report", async () => {
    const { skill, agent, reports } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }));
    reports.length = 0;
    const reply = await invoke(skill, question("QuestionCanIntent", "you send the report to my telegram", { attributes: asked.attributes }));
    expect(reply.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    expect(reports).toEqual([CHAT_ID]);
    expect(agent?.asked).toEqual([]);
  });

  it("'what's the code' reads the live pairing code, and 'can you link my telegram' issues one", async () => {
    const { skill, agent } = await setup();
    const linked = await invoke(skill, question("QuestionCanIntent", "you link my telegram"));
    expect(linked.ssml).toContain('<say-as interpret-as="digits">481516</say-as>');
    const code = await invoke(skill, question("QuestionWhatsIntent", "the code", { attributes: linked.attributes }));
    expect(code.ssml).toContain('<say-as interpret-as="digits">481516</say-as>');
    expect(code.text).toContain("more minute");
    expect(agent?.asked).toEqual([]);
  });

  it("portfolio and help asked as questions get their fixed answers", async () => {
    const { skill, agent } = await setup();
    expect((await invoke(skill, question("QuestionWhatsIntent", "in my wallet"))).text).toContain("Your portfolio is coming soon.");
    expect((await invoke(skill, question("QuestionWhatIntent", "can you do"))).text).toContain("Coin Gecko API");
    expect(agent?.asked).toEqual([]);
  });
});

describe("AskTokenIntent", () => {
  it("a matched token keeps the fast deterministic verdict", async () => {
    const { skill, agent, queries } = await setup();
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }));
    expect(reply.text).toContain("Bonk looks low risk.");
    expect(queries).toEqual(["bonk"]);
    expect(agent?.asked).toEqual([]);
  });

  it("an unmatched token name is still looked up as a token", async () => {
    const { skill, agent, queries } = await setup();
    await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("zzzcoin") }));
    expect(queries[0]).toBe("zzzcoin");
    expect(agent?.asked).toEqual([]);
  });

  it("a whole question in the slot goes to the agent instead of a token lookup", async () => {
    const { skill, agent, queries } = await setup({ agent: fakeAgent(async () => answerOf("BB84 and Jordglob are trending.")) });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("trending on solana today") }));
    expect(agent?.asked[0]).toMatchObject({ text: "trending on solana today", profile: "voice" });
    expect(queries).toEqual([]);
    expect(reply.text).toBe("BB84 and Jordglob are trending. Anything else?");
  });

  it("without the agent, a question in the slot is treated as before", async () => {
    const { skill, queries } = await setup({ agent: null, lookup: async (query) => ({ kind: "not_found", query, otherChainCount: 0, notes: [] }) });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("a rug pull") }));
    expect(queries.length).toBeGreaterThan(0);
    expect(reply.text).toContain("I couldn't find a Solana token called");
  });
});

describe("questions and the voice deadline", () => {
  /**
   * The first voice attempt never finishes in time and settles only when the
   * skill cancels it. The second, started with more time, gives `continued`
   * (never settling when none is given). The chat profile gives `late`.
   */
  const slowVoice = (late: AgentAnswer | Error, continued?: AgentAnswer | Error | Promise<AgentAnswer>) =>
    fakeAgent((options) => {
      if (options.profile === "voice") {
        if (options.signal) {
          return new Promise<AgentAnswer>((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => reject(new AgentError("the request was cancelled", "aborted")));
          });
        }
        if (continued === undefined) return new Promise<AgentAnswer>(() => undefined);
        return continued instanceof Error ? Promise.reject(continued) : Promise.resolve(continued);
      }
      return late instanceof Error ? Promise.reject(late) : Promise.resolve(late);
    });

  it("linked: says the full answer is coming, cancels the voice attempt, and delivers the written answer in Telegram", async () => {
    const full = answerOf("🟡 Grass is rated Be careful. It is up 12% this week.", { toolsUsed: ["check_token", "token_price_history"], checked: [{ query: "grass", assessed: BONK, sameNameCount: 1 }] });
    const agent = slowVoice(full);
    const { skill, answers } = await setup({ linked: true, agent, deps: { deadlineMs: 60 } });

    const started = Date.now();
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump", { newSession: true }));
    expect(Date.now() - started).toBeLessThan(400);
    expect(reply.text).toBe("That one needs a few more seconds. Say yes to hear the answer. I'm also sending it to your Telegram.");
    expect(reply.ended).toBe(false);
    expect(reply.reprompt).toBe("Say yes to hear the answer, or ask me something else.");

    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]).toMatchObject({ chatId: CHAT_ID, question: "why did grass pump" });
    expect(answers[0]?.answer?.text).toBe(full.text);
    // The voice attempt was cancelled, a second one started with more time, and the written one ran on the chat profile with no voice budget.
    expect(agent.asked.map((a) => a.profile)).toEqual(["voice", "voice", "chat"]);
    expect(agent.asked[0]?.signal?.aborted).toBe(true);
    expect(agent.asked[1]?.timeoutMs).toBe(QUESTION_CONTINUE_MS);
    expect(agent.asked[2]?.timeoutMs).toBeUndefined();
  });

  it("the late answer arrives as a Telegram message with the question, the attribution and a report button", async () => {
    const sent: Array<{ chatId: number; text: string; options: Record<string, unknown> }> = [];
    const notifier = createTelegramNotifier({ sendMessage: async (chatId: number, text: string, options: Record<string, unknown>) => void sent.push({ chatId, text, options }) } as never);
    await notifier.sendAnswer(CHAT_ID, "why did grass pump", {
      text: "🟡 Grass is rated Be careful. It is up 12% this week & <volatile>.",
      toolsUsed: ["check_token"],
      checked: [{ assessed: BONK }],
    });
    expect(sent[0]?.chatId).toBe(CHAT_ID);
    expect(sent[0]?.text).toMatch(/^🎙 <i>You asked Alexa “why did grass pump”<\/i>\n\n🟡 Grass is rated Be careful\./);
    expect(sent[0]?.text).toContain("&amp; &lt;volatile&gt;");
    expect(sent[0]?.text).toContain('Powered by <a href="https://www.coingecko.com/en/api/">Coingecko API</a>');
    const markup = sent[0]?.options["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    expect(markup.inline_keyboard.flat()).toEqual([{ text: "Full report: BONK", callback_data: `chk:${BONK.facts.mint}` }]);

    await notifier.sendAnswer(CHAT_ID, "why did grass pump", null);
    expect(sent[1]?.text).toContain("I couldn't finish answering that.");
  });

  it("unlinked: offers the answer, keeps working on it, and sends nothing anywhere", async () => {
    const agent = slowVoice(answerOf("never sent"));
    const { skill, answers } = await setup({ agent, deps: { deadlineMs: 40 } });
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump"));
    expect(reply.text).toBe("That one needs a few more seconds. Say yes to hear the answer.");
    expect(reply.ended).toBe(false);
    await sleep(80);
    expect(answers).toEqual([]);
    expect(agent.asked.map((a) => a.profile)).toEqual(["voice", "voice"]);
    expect(agent.asked[0]?.signal?.aborted).toBe(true);
  });

  it("yes: speaks the answer that was finished in the meantime, and remembers it like any other", async () => {
    const agent = slowVoice(answerOf("unused"), answerOf("Grass is up 12 percent this week."));
    const { skill } = await setup({ agent, deps: { deadlineMs: 40 } });
    const slow = await invoke(skill, question("QuestionWhyIntent", "did grass pump", { newSession: true }));
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: slow.attributes }));
    expect(reply.text).toBe("Grass is up 12 percent this week. Anything else?");
    expect((reply.attributes["turns"] as Array<{ user: string }>).at(-1)?.user).toBe("why did grass pump");
    // Said once: a second yes has nothing waiting.
    const again = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: reply.attributes }));
    expect(again.text).toContain("There's nothing waiting for a yes or no.");
  });

  it("yes, too early: asks for a moment and keeps the answer for the next yes", async () => {
    let finish: (answer: AgentAnswer) => void = () => undefined;
    const agent = slowVoice(answerOf("unused"), new Promise<AgentAnswer>((resolve) => (finish = resolve)));
    const { skill } = await setup({ agent, deps: { deadlineMs: 40 } });
    const slow = await invoke(skill, question("QuestionWhyIntent", "did grass pump", { newSession: true }));
    const early = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: slow.attributes }));
    expect(early.text).toBe("Still working on it. Give me a moment, then say yes again.");
    expect(early.ended).toBe(false);
    finish(answerOf("Grass is up 12 percent this week."));
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: early.attributes }));
    expect(reply.text).toBe("Grass is up 12 percent this week. Anything else?");
  });

  it("yes, but the second attempt failed: apologises", async () => {
    const agent = slowVoice(answerOf("unused"), new AgentError("the answer ran out of time", "timeout"));
    const { skill } = await setup({ agent, deps: { deadlineMs: 40 } });
    const slow = await invoke(skill, question("QuestionWhyIntent", "did grass pump", { newSession: true }));
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: slow.attributes }));
    expect(reply.text).toContain("Sorry, I couldn't answer that just now.");
  });

  it("no: skips the answer and keeps the session open", async () => {
    const agent = slowVoice(answerOf("unused"), answerOf("Grass is up 12 percent this week."));
    const { skill } = await setup({ agent, deps: { deadlineMs: 40 } });
    const slow = await invoke(skill, question("QuestionWhyIntent", "did grass pump", { newSession: true }));
    const reply = await invoke(skill, intentRequest("AMAZON.NoIntent", {}, { attributes: slow.attributes }));
    expect(reply.text).toBe("Okay, I'll skip that one. What else would you like to know?");
    expect(reply.ended).toBe(false);
    const yes = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: reply.attributes }));
    expect(yes.text).toContain("There's nothing waiting for a yes or no.");
  });

  it("a new question replaces the one that was waiting", async () => {
    let calls = 0;
    const agent = fakeAgent((options) => {
      calls++;
      if (calls === 1) return new Promise<AgentAnswer>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new AgentError("cancelled", "aborted"))));
      if (calls === 2) return Promise.resolve(answerOf("The old answer."));
      return Promise.resolve(answerOf("A rug pull is when the makers take the money."));
    });
    const { skill } = await setup({ agent, deps: { deadlineMs: 40 } });
    const slow = await invoke(skill, question("QuestionWhyIntent", "did grass pump", { newSession: true }));
    const next = await invoke(skill, question("QuestionWhatIntent", "is a rug pull", { attributes: slow.attributes }));
    expect(next.text).toBe("A rug pull is when the makers take the money. Anything else?");
    const yes = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: next.attributes }));
    expect(yes.text).toContain("There's nothing waiting for a yes or no.");
  });

  it("says it is on it when the answer takes a while, once, and still gives the answer", async () => {
    const said: string[] = [];
    const agent = fakeAgent(async () => {
      await sleep(120);
      return answerOf("Grass is up 12 percent this week.");
    });
    const { skill } = await setup({ agent, deps: { deadlineMs: 2_000, progressAfterMs: 30, random: () => 0, progress: async (_input, speech) => void said.push(speech) } });
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump"));
    expect(said).toEqual(["I'm on it. One moment."]);
    expect(reply.text).toBe("Grass is up 12 percent this week. Anything else?");
  });

  it("says nothing extra when the answer is quick, and a failure to say it changes nothing", async () => {
    const said: string[] = [];
    const quick = await setup({ agent: fakeAgent(), deps: { progressAfterMs: 30, progress: async (_input, speech) => void said.push(speech) } });
    await invoke(quick.skill, question("QuestionWhatIntent", "is a rug pull"));
    await sleep(60);
    expect(said).toEqual([]);

    const slow = fakeAgent(async () => {
      await sleep(100);
      return answerOf("Here is an answer.");
    });
    const broken = await setup({ agent: slow, deps: { deadlineMs: 2_000, progressAfterMs: 20, progress: async () => Promise.reject(new Error("no route")) } });
    const reply = await invoke(broken.skill, question("QuestionWhatIntent", "is a rug pull"));
    expect(reply.text).toBe("Here is an answer. Anything else?");
  });

  it("the agent running out of its own budget is the same as the deadline passing", async () => {
    const agent = fakeAgent(async (options) => {
      if (options.profile === "voice") throw new AgentError("the answer ran out of time", "timeout");
      return answerOf("The written answer.");
    });
    const { skill, answers } = await setup({ linked: true, agent });
    const reply = await invoke(skill, question("QuestionHowIntent", "has jup done this week"));
    expect(reply.text).toContain("I'm also sending it to your Telegram.");
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]?.answer?.text).toBe("The written answer.");
  });

  it("if the written answer fails too, Telegram is told instead of being left waiting", async () => {
    const { skill, answers } = await setup({ linked: true, agent: slowVoice(new AgentError("Claude request failed: rate limited", "api")), deps: { deadlineMs: 40 } });
    await invoke(skill, question("QuestionWhyIntent", "did grass pump"));
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]).toEqual({ chatId: CHAT_ID, question: "why did grass pump", answer: null });
  });

  it("an agent failure that is not about time gets an apology and nothing is sent", async () => {
    const { skill, answers } = await setup({
      linked: true,
      agent: fakeAgent(async () => {
        throw new AgentError("Claude request failed: authentication failed", "api");
      }),
    });
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump"));
    expect(reply.text).toBe("Sorry, I couldn't answer that just now. Please try again, or ask me about a token.");
    expect(reply.text).not.toContain("authentication");
    expect(reply.ended).toBe(false);
    await sleep(30);
    expect(answers).toEqual([]);
  });

  it("an answer that arrives in time is spoken and nothing goes to Telegram", async () => {
    const { skill, answers } = await setup({
      linked: true,
      deps: { deadlineMs: 500 },
      agent: fakeAgent(async () => {
        await sleep(30);
        return answerOf("A rug pull is when a token's makers take the money and vanish.");
      }),
    });
    const reply = await invoke(skill, question("QuestionWhatIntent", "is a rug pull"));
    expect(reply.text).toBe("A rug pull is when a token's makers take the money and vanish. Anything else?");
    await sleep(30);
    expect(answers).toEqual([]);
  });
});

describe("question rate limit by voice", () => {
  it("stops calling the agent after the hourly allowance, and token checks keep working", async () => {
    const { skill, agent, queries } = await setup({ deps: { agentCallsPerHour: 2 } });
    for (let i = 0; i < 2; i++) expect((await invoke(skill, question("QuestionWhyIntent", "is the market down"))).text).toContain("Here is an answer.");
    const refused = await invoke(skill, question("QuestionWhyIntent", "is the market down"));
    expect(refused.text).toBe("You've asked a lot of questions this hour, so I need a short break. I can still check a token: is Bonk safe?");
    expect(refused.ended).toBe(false);
    expect(agent?.asked).toHaveLength(2);

    const check = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }));
    expect(check.text).toContain("Bonk looks low risk.");
    expect(queries).toEqual(["bonk"]);
  });

  it("the allowance is per Alexa account", async () => {
    const { skill, agent } = await setup({ deps: { agentCallsPerHour: 1 } });
    await invoke(skill, question("QuestionWhyIntent", "is the market down"));
    await invoke(skill, question("QuestionWhyIntent", "is the market down", { userId: "amzn1.ask.account.SOMEONEELSE" }));
    expect(agent?.asked).toHaveLength(2);
  });
});

describe("fallback hint", () => {
  it("tells people they can just ask in their own words", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("AMAZON.FallbackIntent", {}));
    expect(reply.text).toContain("Just ask in your own words");
    // The hint takes the next two things off the suggestion deck: a token check, then a question.
    expect(reply.text).toContain("are whales buying");
    expect(reply.text).toContain("send the report to my telegram");
    expect(reply.ended).toBe(false);
  });
});

describe("words that point at what was just said, not at a token", () => {
  it.each(["the report", "report", "the full report", "that", "it", "this one", "the answer", "the list", "the full list", "everything", "the results", "all the details", "my telegram", "the info", "The Report."])(
    "names no token: %s",
    (heard) => {
      expect(isGenericReportPhrase(heard)).toBe(true);
    },
  );

  it.each(["bonk", "the bonk report", "grass", "dog wif hat", "the report for jupiter", "ethena"])("names something: %s", (heard) => {
    expect(isGenericReportPhrase(heard)).toBe(false);
  });

  it.each([
    ["send the report to my telegram", null],
    ["send the full report", null],
    ["send me the report", null],
    ["send that to my phone", null],
    ["send it to my telegram", null],
    ["can you send the list to my telegram", null],
    ["send the report on telegram", null],
    ["please send me the whole report to my phone", null],
    ["send the grass report to my telegram", "grass"],
    ["send me the full bonk report", "bonk"],
    ["can you send the report for bonk to my telegram", "bonk"],
    ["send the report on dog wif hat", "dog wif hat"],
    ["i have linked my telegram send the jupiter report", "jupiter"],
  ])("in a whole sentence: %s -> %s", (sentence, token) => {
    expect(reportTokenFromSpeech(sentence)?.spoken ?? null).toBe(token);
  });
});

describe("'send the report' after a question", () => {
  const TRENDING_SPOKEN = "The top trending Solana tokens today are Fartcoin, Pengu, Bonk, Jupiter and Popcat.";
  const TRENDING_WRITTEN = "Trending on Solana today:\n1. Fartcoin (FARTCOIN) $0.91, up 12%\n2. Pudgy Penguins (PENGU) ...";
  const TRENDING_QUESTION = "what's trending on solana today";
  const ETHENA: Assessed = (() => {
    const facts = healthyFacts({ name: "Ethena", symbol: "ENA" });
    return { facts, report: assessRisk(facts) };
  })();

  /** Speaks the short list by voice and writes the long one for the chat profile, like the real agent. */
  const trendingAgent = (voice: Partial<AgentAnswer> = {}) =>
    fakeAgent(async (options) =>
      options.profile === "voice" ? answerOf(TRENDING_SPOKEN, { toolsUsed: ["trending_solana"], ...voice }) : answerOf(TRENDING_WRITTEN, { toolsUsed: ["trending_solana"] }),
    );
  const askTrending = (skill: Parameters<typeof invoke>[0], options: Parameters<typeof intentRequest>[2] = {}) =>
    invoke(skill, question("QuestionWhatsIntent", "trending on solana today", options));

  it("attaches a trending APL card on a screen-enabled device, built from the tool's own rows", async () => {
    const trendingTokens = [{ rank: 1, token: "Fartcoin", contract_address: "mint1", price: "$0.91", change_24h: "+12%", volume_24h: "$1M", trades_24h: "900", pool_size: "$500K", pool_age: "2 years", listed_on_coingecko: "yes" }];
    const { skill } = await setup({ agent: trendingAgent({ trendingTokens }) });
    const reply = await askTrending(skill, { apl: true });
    const directives = reply.envelope.response.directives ?? [];
    expect(directives).toHaveLength(1);
    const datasources = (directives[0] as { datasources?: { card?: { title?: string; rows?: unknown[] } } }).datasources;
    expect(datasources?.card?.title).toBe("Trending on Solana");
    expect(datasources?.card?.rows).toEqual([expect.objectContaining({ lead: "1", label: "Fartcoin", value: "$0.91", tag: expect.objectContaining({ text: "+12%" }) })]);
  });

  it("adds no directive on a voice-only device", async () => {
    const trendingTokens = [{ rank: 1, token: "Fartcoin", contract_address: "mint1", price: "$0.91", change_24h: "+12%", volume_24h: "$1M", trades_24h: "900", pool_size: "$500K", pool_age: "2 years", listed_on_coingecko: "yes" }];
    const { skill: voiceOnlyDevice } = await setup({ agent: trendingAgent({ trendingTokens }) });
    expect((await askTrending(voiceOnlyDevice)).envelope.response.directives ?? []).toHaveLength(0);
  });

  describe("every answer brings its own card, so the screen never keeps the one before", () => {
    const cardOf = (reply: Awaited<ReturnType<typeof invoke>>) => {
      const directives = (reply.envelope.response.directives ?? []).filter((d) => d.type === "Alexa.Presentation.APL.RenderDocument");
      expect(directives).toHaveLength(1);
      return (directives[0] as unknown as { datasources: { card: { title: string; subtitle?: string; body?: string; badge?: { text: string }; rows: Array<Record<string, unknown>> } } }).datasources.card;
    };

    it("an answer with nothing to list is shown as text under the question", async () => {
      const { skill } = await setup({ agent: fakeAgent(async () => answerOf("A rug pull is when the makers take the money.")) });
      const card = cardOf(await invoke(skill, question("QuestionWhatIntent", "is a rug pull", { apl: true })));
      expect(card).toMatchObject({ title: "Gecko Guard", subtitle: "What is a rug pull", body: "A rug pull is when the makers take the money.", rows: [] });
    });

    it("a list a tool prepared (top coins of a kind) is shown with its pictures and changes", async () => {
      const display = { title: "Top Solana AI coins", subtitle: "By market cap. Size is not safety", rows: [{ rank: 1, label: "Render", value: "$605M", change: "+4.9%", imageUrl: "https://coin-images.coingecko.com/render.png" }] };
      const { skill } = await setup({ agent: fakeAgent(async () => answerOf("Render is the biggest.", { toolsUsed: ["solana_category_top"], display })) });
      const card = cardOf(await invoke(skill, question("QuestionFindIntent", "top 3 ai tokens on solana", { apl: true })));
      expect(card.title).toBe("Top Solana AI coins");
      expect(card.rows).toEqual([expect.objectContaining({ lead: "1", label: "Render", value: "$605M", icon: "https://coin-images.coingecko.com/render.png", tag: expect.objectContaining({ text: "+4.9%" }) })]);
    });

    it("an answer that checked one token shows that token's verdict, and says how many share its name", async () => {
      const { skill } = await setup({ agent: fakeAgent(async () => answerOf("SBT is medium risk.", { toolsUsed: ["check_token"], checked: [{ query: "sbt", assessed: BONK, sameNameCount: 4 }] })) });
      const card = cardOf(await invoke(skill, question("QuestionTellMeIntent", "about sbt", { apl: true })));
      expect(card.subtitle).toBe("The most established of 4 tokens with this name");
      expect(card.badge?.text).toBeTruthy();
    });

    it("an answer that checked several shows them side by side with their ratings", async () => {
      const checked = [{ query: "bonk", assessed: BONK, sameNameCount: 1 }, { query: "wif", assessed: BONK, sameNameCount: 1 }];
      const { skill } = await setup({ agent: fakeAgent(async () => answerOf("Both are medium risk.", { toolsUsed: ["compare_tokens"], checked })) });
      const card = cardOf(await invoke(skill, question("QuestionCompareIntent", "bonk and wif", { apl: true })));
      expect(card.title).toBe("Risk comparison");
      expect(card.rows).toHaveLength(2);
      expect(card.rows[0]).toMatchObject({ tag: expect.objectContaining({ text: expect.any(String) }) });
    });

    it("a slow question puts a working note on the screen in place of the old card", async () => {
      const agent = fakeAgent((options) => (options.signal ? new Promise<AgentAnswer>((_r, reject) => options.signal?.addEventListener("abort", () => reject(new AgentError("cancelled", "aborted")))) : new Promise<AgentAnswer>(() => undefined)));
      const { skill } = await setup({ agent, deps: { deadlineMs: 40 } });
      const card = cardOf(await invoke(skill, question("QuestionWhyIntent", "did grass pump", { apl: true })));
      expect(card).toMatchObject({ subtitle: "Why did grass pump", body: "Working on it. Say yes to hear the answer." });
    });
  });

  it("the live bug: 'send the report to my telegram' arrives with {token} = 'the report', and the trending answer is sent, never a token", async () => {
    const agent = trendingAgent();
    const { skill, queries, reports, answers } = await setup({ linked: true, agent });
    const asked = await askTrending(skill);
    expect(asked.text).toBe(`${TRENDING_SPOKEN} Anything else?`);

    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { attributes: asked.attributes }));
    expect(sent.text).toBe("The full answer is on its way to your Telegram. Anything else?");
    expect(sent.text).not.toMatch(/ethena|report report/i);
    expect(sent.ended).toBe(false);

    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]).toMatchObject({ chatId: CHAT_ID, question: TRENDING_QUESTION, answer: { text: TRENDING_WRITTEN, toolsUsed: ["trending_solana"] } });
    // "report" was never looked up as a token, and no token card went out.
    expect(queries).toEqual([]);
    expect(reports).toEqual([]);
    // The written version came from the chat profile, asked the same question.
    expect(agent.asked.map((a) => [a.profile, a.text])).toEqual([["voice", TRENDING_QUESTION], ["chat", TRENDING_QUESTION]]);
    expect(agent.asked[1]?.history).toEqual([]);
  });

  it("the same when Alexa's entity resolution turned 'the report' into one of our tokens", async () => {
    const { skill, queries, reports, answers } = await setup({ linked: true, agent: trendingAgent() });
    const asked = await askTrending(skill);
    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: matched("the report", "ethena", "ethena") }, { attributes: asked.attributes }));
    expect(sent.text).toBe("The full answer is on its way to your Telegram. Anything else?");
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect([queries, reports]).toEqual([[], []]);
  });

  it("a token the agent checked on the way to a wider answer does not become 'the report'", async () => {
    const checked = [{ query: "ethena", assessed: ETHENA, sameNameCount: 1 }];
    const { skill, queries, reports, answers } = await setup({ linked: true, agent: trendingAgent({ toolsUsed: ["trending_solana", "check_token"], checked }) });
    const asked = await askTrending(skill);
    expect(asked.attributes["lastTopic"]).toBe("answer");
    expect(asked.attributes["lastToken"]).toBeUndefined();

    const sent = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
    expect(sent.text).toBe("The full answer is on its way to your Telegram. Anything else?");
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]?.question).toBe(TRENDING_QUESTION);
    expect([queries, reports]).toEqual([[], []]);
  });

  it.each(["the report", "the full report", "that", "it", "the answer", "the list", "everything", "the results", "this one", "my telegram"])(
    "{token} = '%s' is never looked up",
    async (heard) => {
      const { skill, queries, answers } = await setup({ linked: true, agent: trendingAgent() });
      const asked = await askTrending(skill);
      await invoke(skill, intentRequest("SendReportIntent", { token: unmatched(heard) }, { attributes: asked.attributes }));
      await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
      expect(queries).toEqual([]);
    },
  );

  it("said as a question ('can you send that to my telegram') it is the same request", async () => {
    const agent = trendingAgent();
    const { skill, queries, answers } = await setup({ linked: true, agent });
    const asked = await askTrending(skill);
    const sent = await invoke(skill, question("QuestionCanIntent", "you send that to my telegram", { attributes: asked.attributes }));
    expect(sent.text).toBe("The full answer is on its way to your Telegram. Anything else?");
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(queries).toEqual([]);
    expect(agent.asked.map((a) => a.text)).toEqual([TRENDING_QUESTION, TRENDING_QUESTION]);
  });

  it("the most recent topic wins: a token asked about after the answer, and an answer given after the token", async () => {
    const { skill, queries, reports, answers } = await setup({ linked: true, agent: trendingAgent() });
    const trending = await askTrending(skill);
    const bonk = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }, { attributes: trending.attributes }));
    expect(bonk.attributes["lastTopic"]).toBe("token");
    queries.length = 0;
    reports.length = 0;
    const card = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { attributes: bonk.attributes }));
    expect(card.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    expect([queries, reports, answers]).toEqual([["bonk"], [CHAT_ID], []]);

    const again = await askTrending(skill, { attributes: card.attributes });
    expect(again.attributes["lastTopic"]).toBe("answer");
    expect(again.attributes["lastToken"]).toMatchObject({ spoken: "bonk" });
    const written = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: again.attributes }));
    expect(written.text).toBe("The full answer is on its way to your Telegram. Anything else?");
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(reports).toEqual([CHAT_ID]);
  });

  it("a token named in the request still wins over the answer, with the filler words around it dropped", async () => {
    const { skill, queries, reports, answers } = await setup({ linked: true, agent: trendingAgent() });
    const asked = await askTrending(skill);
    const matchedToken = await invoke(skill, intentRequest("SendReportIntent", { token: matched("bonk", "bonk") }, { attributes: asked.attributes }));
    expect(matchedToken.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    const heardOnly = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the grass report") }, { attributes: asked.attributes }));
    expect(heardOnly.text).toBe("I've sent the full grass report to your Telegram. Anything else?");
    expect(queries).toEqual(["bonk", "grass"]);
    expect(reports).toHaveLength(2);
    expect(answers).toEqual([]);
  });

  it("an answer about one token keeps that token's card as the report", async () => {
    const agent = fakeAgent(async () => answerOf("Bonk is up 12% this week.", { checked: [{ query: "bonk", assessed: BONK, sameNameCount: 1 }], toolsUsed: ["check_token", "token_price_history"] }));
    const { skill, reports, answers } = await setup({ linked: true, agent });
    const asked = await invoke(skill, question("QuestionHowIntent", "has bonk done this week"));
    expect(asked.attributes["lastTopic"]).toBe("token");
    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { attributes: asked.attributes }));
    expect(sent.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    expect([reports, answers]).toEqual([[CHAT_ID], []]);
  });

  it("in a new session, the answer this account got a moment ago is still 'the report'; ten minutes later it is not", async () => {
    let now = 1_800_000_000_000;
    const { skill, answers, queries } = await setup({ linked: true, agent: trendingAgent(), deps: { now: () => now } });
    await askTrending(skill, { newSession: true });
    now += 4 * 60_000;
    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { newSession: true }));
    expect(sent.text).toBe("The full answer is on its way to your Telegram.");
    expect(sent.ended).toBe(true);
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });

    const other = await invoke(skill, intentRequest("SendReportIntent", {}, { newSession: true, userId: "amzn1.ask.account.OTHER" }));
    expect(other.text).toContain("Your Telegram isn't linked yet.");
    now += 11 * 60_000;
    const late = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { newSession: true }));
    expect(late.text).toBe("Which token's report should I send? Say, for example: send the Bonk report to my telegram.");
    expect(answers).toHaveLength(1);
    expect(queries).toEqual([]);
  });

  it("in a new session, a token asked about after the answer is the more recent topic", async () => {
    let now = 1_800_000_000_000;
    const { skill, answers, reports } = await setup({ linked: true, agent: trendingAgent(), deps: { now: () => now } });
    await askTrending(skill, { newSession: true });
    now += 60_000;
    await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }, { newSession: true }));
    now += 60_000;
    const sent = await invoke(skill, intentRequest("SendReportIntent", {}, { newSession: true }));
    expect(sent.text).toBe("I've sent the full bonk report to your Telegram.");
    expect(reports).toHaveLength(2);
    expect(answers).toEqual([]);
  });

  it("with nothing remembered, 'the report' gets the which-report question and no lookup", async () => {
    const { skill, queries, reports, answers } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { newSession: true }));
    expect(reply.text).toBe("Which token's report should I send? Say, for example: send the Bonk report to my telegram.");
    expect(reply.ended).toBe(false);
    expect([queries, reports, answers]).toEqual([[], [], []]);
  });

  it("a follow-up question is written out with the conversation before it, not with its own spoken answer", async () => {
    const agent = fakeAgent(async (options) => answerOf(options.profile === "voice" ? `Spoken: ${options.text}.` : `Written: ${options.text}.`, { toolsUsed: ["trending_solana"] }));
    const { skill, answers } = await setup({ linked: true, agent });
    const first = await askTrending(skill);
    const second = await invoke(skill, question("QuestionWhichIntent", "of those is the biggest", { attributes: first.attributes }));
    await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: second.attributes }));
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]).toMatchObject({ question: "which of those is the biggest", answer: { text: "Written: which of those is the biggest." } });
    expect(agent.asked[2]).toMatchObject({ profile: "chat", history: [{ user: TRENDING_QUESTION, assistant: `Spoken: ${TRENDING_QUESTION}.` }] });
  });

  it("if the written version fails, or comes back as a fixed fallback reply, what was spoken is sent instead", async () => {
    for (const late of [new AgentError("the model request failed", "api"), answerOf("I couldn't answer that just now.", { source: "fallback" })]) {
      const agent = fakeAgent(async (options) => {
        if (options.profile === "voice") return answerOf(TRENDING_SPOKEN, { toolsUsed: ["trending_solana"], checked: [{ query: "ethena", assessed: ETHENA, sameNameCount: 1 }] });
        if (late instanceof Error) throw late;
        return late;
      });
      const { skill, answers } = await setup({ linked: true, agent });
      const asked = await askTrending(skill);
      const sent = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
      expect(sent.text).toBe("The full answer is on its way to your Telegram. Anything else?");
      await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
      expect(answers[0]).toMatchObject({ chatId: CHAT_ID, question: TRENDING_QUESTION, answer: { text: TRENDING_SPOKEN, toolsUsed: ["trending_solana"] } });
      // The token it checked keeps its "Full report" button under the message.
      expect(answers[0]?.answer?.checked).toEqual([{ assessed: { facts: { mint: ETHENA.facts.mint, symbol: "ENA", name: "Ethena" } } }]);
    }
  });

  it("with no question allowance left, sends what was spoken right away and says it was sent", async () => {
    const agent = trendingAgent();
    const { skill, answers } = await setup({ linked: true, agent, deps: { agentCallsPerHour: 1 } });
    const asked = await askTrending(skill);
    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { attributes: asked.attributes }));
    expect(sent.text).toBe("I've sent that to your Telegram. Anything else?");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ question: TRENDING_QUESTION, answer: { text: TRENDING_SPOKEN } });
    expect(agent.asked).toHaveLength(1);
  });

  it("is honest about delivery of the spoken answer: on its way while unconfirmed, an apology when it fails", async () => {
    const send = async (sendAnswer: PhoneNotifier["sendAnswer"]) => {
      const base = await setup({ linked: true });
      const phone: PhoneNotifier = { sendReport: async () => undefined, sendNotFound: async () => undefined, sendProblem: async () => undefined, sendTradeProposal: async () => undefined, sendAnswer };
      const { skill } = await setup({ linked: true, agent: trendingAgent(), deps: { agentCallsPerHour: 1, deliveryGraceMs: 15, phone, linker: base.linker } });
      const asked = await askTrending(skill);
      return invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
    };
    expect((await send(() => sleep(200))).text).toBe("The full answer is on its way to your Telegram. Anything else?");
    const failed = await send(async () => {
      throw new Error("403: bot was blocked by the user");
    });
    expect(failed.text).toBe("I couldn't send that to your Telegram just now. Anything else?");
  });

  it("an unlinked user is told how to link, and nothing is asked again or sent", async () => {
    const agent = trendingAgent();
    const { skill, answers, queries } = await setup({ agent });
    const asked = await askTrending(skill);
    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { attributes: asked.attributes }));
    expect(sent.text).toBe("Your Telegram isn't linked yet. Say: link my telegram, and I'll give you a code.");
    expect(agent.asked).toHaveLength(1);
    expect([answers, queries]).toEqual([[], []]);
  });

  it("ignores a remembered answer that is not shaped like one, and trims one that is", async () => {
    const { skill, answers } = await setup({ linked: true, agent: null });
    for (const lastAnswer of ["trending", { question: "q" }, { question: "", text: "a" }, { question: "q", text: 7 }, { question: "q", text: "a".repeat(5_000) }]) {
      const reply = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: { lastAnswer, lastTopic: "answer" } }));
      expect(reply.text).toContain("Which token's report should I send?");
    }
    const lastAnswer = { question: "q", text: "a", toolsUsed: ["trending_solana", 7, "x".repeat(99)], checked: [{ mint: "not a mint" }, "junk", { mint: BONK.facts.mint, symbol: 5, name: "Bonk" }] };
    const reply = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: { lastAnswer, lastTopic: "answer" } }));
    expect(reply.text).toBe("I've sent that to your Telegram. Anything else?");
    expect(answers).toEqual([{ chatId: CHAT_ID, question: "q", answer: { text: "a", toolsUsed: ["trending_solana"], checked: [{ assessed: { facts: { mint: BONK.facts.mint, symbol: null, name: "Bonk" } } }] } }]);
  });

  it("logs how the slot was read and which topic was chosen, and nothing that identifies the user", async () => {
    const lines: Array<{ message: string; meta: Record<string, unknown> | undefined }> = [];
    const logger: Logger = { debug: (message, meta) => void lines.push({ message, meta }), info: () => undefined, warn: () => undefined, error: () => undefined };
    const { skill } = await setup({ linked: true, agent: trendingAgent(), deps: { logger } });
    const sendLines = () => lines.filter((line) => line.message === "alexa: send report").map((line) => line.meta);

    await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { userId: "amzn1.ask.account.NOBODY" }));
    const asked = await askTrending(skill);
    await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("the report") }, { attributes: asked.attributes }));
    await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
    await invoke(skill, intentRequest("SendReportIntent", { token: matched("bonk", "bonk") }, { attributes: asked.attributes }));
    const bonk = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("grass") }, { attributes: asked.attributes }));
    await invoke(skill, question("QuestionCanIntent", "you send the report to my telegram", { attributes: bonk.attributes }));
    await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("send the wif report to my telegram") }, { attributes: bonk.attributes }));

    expect(sendLines()).toEqual([
      { source: "intent", slot: "generic", topic: "none", linked: false },
      { source: "intent", slot: "generic", topic: "last_answer", linked: true },
      { source: "intent", slot: "empty", topic: "last_answer", linked: true },
      { source: "intent", slot: "matched", topic: "named_token", linked: true },
      { source: "intent", slot: "unmatched", topic: "named_token", linked: true },
      { source: "question", slot: "none", topic: "last_token", linked: true },
      { source: "ask_slot", slot: "named", topic: "named_token", linked: true },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/amzn1\.ask\.account|TESTUSER|NOBODY/);
  });
});
