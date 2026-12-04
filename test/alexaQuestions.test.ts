import { describe, expect, it, vi } from "vitest";
import { AgentError, type AgentAnswer, type AskOptions } from "../src/agent/agent.js";
import type { PhoneAnswer, PhoneNotifier } from "../src/alexa/phone.js";
import { buildQuestion, QUESTION_CARRIERS, routeQuestion, slotLooksLikeQuestion, SPOKEN_ANSWER_MAX_WORDS, toSpeech } from "../src/alexa/questions.js";
import { createAlexaSkill, type AlexaSkillDeps } from "../src/alexa/skill.js";
import { wordCount } from "../src/alexa/voice.js";
import { createTelegramNotifier } from "../src/bot/notifier.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { templateExplanation } from "../src/llm/explain.js";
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
  const skill = createAlexaSkill({ guard, linker, phone, agent, botUsername: "gecko_guard_test_bot", ...options.deps });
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
    expect(routeQuestion("could you buy 500 rupees of bonk")).toEqual({ kind: "trade", side: "buy" });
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
    expect(agent?.asked[0]?.timeoutMs).toBeLessThanOrEqual(6_500);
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
    expect(reply.text).toBe("I can only check tokens right now. Ask me, for example: is BONK safe?");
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
    const reply = await invoke(skill, question("QuestionCouldIntent", "you buy 500 rupees of bonk"));
    expect(reply.text).toBe("I never trade by myself. To send a buy request to your phone, say it as an order with an amount, like: buy 500 rupees of BONK.");
    expect(reply.attributes).not.toHaveProperty("pendingTrade");
    expect(reply.ended).toBe(false);
    expect(agent?.asked).toEqual([]);
    expect(trades).toEqual([]);

    // The fixed intent, with its spoken confirmation, is the only way to a trade request.
    const order = await invoke(skill, intentRequest("BuyIntent", { amount: "500", currency: matched("rupees", "INR"), token: matched("bonk", "bonk") }));
    expect(order.text).toBe("You want to buy 500 rupees of bonk. Should I send it to your phone for approval?");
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
    expect((await invoke(skill, question("QuestionWhatIntent", "can you do"))).text).toContain("CoinGecko API");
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
  const slowVoice = (late: AgentAnswer | Error) =>
    fakeAgent((options) => {
      if (options.profile === "voice") {
        // Never finishes in time; settles only when the skill cancels it.
        return new Promise<AgentAnswer>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new AgentError("the request was cancelled", "aborted")));
        });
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
    expect(reply.text).toBe("That one needs a bit more digging than I have time for here. I'll send the full answer to your Telegram.");
    expect(reply.ended).toBe(false);
    expect(reply.reprompt).not.toBe("");

    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 2_000 });
    expect(answers[0]).toMatchObject({ chatId: CHAT_ID, question: "why did grass pump" });
    expect(answers[0]?.answer?.text).toBe(full.text);
    // The voice attempt was cancelled, and the written one ran on the chat profile with no voice budget.
    expect(agent.asked.map((a) => a.profile)).toEqual(["voice", "chat"]);
    expect(agent.asked[0]?.signal?.aborted).toBe(true);
    expect(agent.asked[1]?.timeoutMs).toBeUndefined();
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
    expect(sent[0]?.text).toContain('Powered by <a href="https://www.coingecko.com/en/api/">CoinGecko API</a>');
    const markup = sent[0]?.options["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    expect(markup.inline_keyboard.flat()).toEqual([{ text: "Full report: BONK", callback_data: `chk:${BONK.facts.mint}` }]);

    await notifier.sendAnswer(CHAT_ID, "why did grass pump", null);
    expect(sent[1]?.text).toContain("I couldn't finish answering that.");
  });

  it("unlinked: says so honestly and sends nothing anywhere", async () => {
    const agent = slowVoice(answerOf("never sent"));
    const { skill, answers } = await setup({ agent, deps: { deadlineMs: 40 } });
    const reply = await invoke(skill, question("QuestionWhyIntent", "did grass pump"));
    expect(reply.text).toBe("That one is taking longer than I have time for here. Ask me again in a moment, or say link my telegram to get full answers on your phone.");
    expect(reply.ended).toBe(false);
    await sleep(80);
    expect(answers).toEqual([]);
    expect(agent.asked.map((a) => a.profile)).toEqual(["voice"]);
    expect(agent.asked[0]?.signal?.aborted).toBe(true);
  });

  it("the agent running out of its own budget is the same as the deadline passing", async () => {
    const agent = fakeAgent(async (options) => {
      if (options.profile === "voice") throw new AgentError("the answer ran out of time", "timeout");
      return answerOf("The written answer.");
    });
    const { skill, answers } = await setup({ linked: true, agent });
    const reply = await invoke(skill, question("QuestionHowIntent", "has jup done this week"));
    expect(reply.text).toContain("I'll send the full answer to your Telegram.");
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
    expect(refused.text).toBe("You've asked a lot of questions this hour, so I need a short break. I can still check a token: is BONK safe?");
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
    expect(reply.text).toContain("what's trending on Solana");
    expect(reply.text).toContain("send the report to my telegram");
    expect(reply.ended).toBe(false);
  });
});
