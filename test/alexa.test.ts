import { describe, expect, it, vi } from "vitest";
import type { PhoneAnswer, PhoneNotifier, PhoneReport } from "../src/alexa/phone.js";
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
const BONK = matched("bonk", "bonk");
const COIN_TICKERS: Record<string, string> = { bonk: "bonk", dogwifcoin: "wif", "pudgy-penguins": "pengu", pepe: "pepe" };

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
  const answers: Array<{ chatId: number; question: string; answer: PhoneAnswer | null }> = [];
  const phone: PhoneNotifier = {
    sendAnswer: async (chatId, question, answer) => void answers.push({ chatId, question, answer }),
    sendReport: async (chatId, report) => void reports.push({ chatId, report }),
    sendNotFound: async (chatId, query) => void notFound.push({ chatId, query }),
    sendProblem: async (chatId, token, err) => void problems.push({ chatId, token, err }),
    sendTradeProposal: async (chatId, trade) => void trades.push({ chatId, trade }),
  };
  return { phone, reports, notFound, problems, trades, answers };
}

interface SetupOptions {
  linked?: boolean;
  lookup?: (query: string) => Promise<LookupResult>;
  deps?: Partial<AlexaSkillDeps>;
  /** One clock for the skill and the pairing codes, so a test can let time pass. */
  now?: () => number;
  /** Pairing codes to hand out, in order. The last one repeats. */
  codes?: string[];
}

async function setup(options: SetupOptions = {}) {
  const store = new MemoryLinkStore();
  if (options.linked) await store.link({ alexaUserId: TEST_USER_ID, chatId: CHAT_ID, linkedAt: "2026-12-04T16:00:00.000Z" });
  const codes = options.codes ?? ["481516"];
  let issued = 0;
  const linker = new AccountLinker(store, {
    generate: () => codes[Math.min(issued++, codes.length - 1)] ?? "481516",
    ...(options.now ? { now: options.now } : {}),
  });
  const guard = fakeGuard(options.lookup ?? (async () => found()));
  const phone = fakePhone();
  const skill = createAlexaSkill({
    guard,
    linker,
    phone: phone.phone,
    botUsername: "gecko_guard_test_bot",
    // The token named in hints comes from the CoinGecko API when the app runs; a test supplies one.
    exampleTokens: () => ["Bonk", "Jupiter", "Popcat"], random: () => 0,
    // TOKEN slot values carry CoinGecko coin ids; the coin list gives the ticker to look up.
    tickerOf: (coinId) => COIN_TICKERS[coinId],
    ...(options.now ? { now: options.now } : {}),
    ...options.deps,
  });
  return { skill, guard, linker, store, ...phone };
}

function testClock(start = 1_800_000_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

const MINUTE = 60_000;
const notFound = async (query: string): Promise<LookupResult> => ({ kind: "not_found", query, otherChainCount: 0, notes: [] });

describe("launch, help and housekeeping", () => {
  it("LaunchRequest welcomes, suggests linking when unlinked, and keeps listening", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, launchRequest());
    expect(reply.text).toContain("Welcome to Gecko Guard.");
    expect(reply.text).toContain("is Bonk safe?");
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

  it("fallback gives a hint and keeps listening, in a conversation and on a first request", async () => {
    const { skill } = await setup();
    for (const newSession of [false, true]) {
      const reply = await invoke(skill, intentRequest("AMAZON.FallbackIntent", {}, { newSession }));
      // No agent in this setup, so only token checks and the wallet are suggested.
      expect(reply.text).toBe(
        "Sorry, I didn't catch that. Just ask in your own words, like: is Bonk safe, or should I buy Popcat. You can also say: send the report to my telegram.",
      );
      expect(reply.ended).toBe(false);
      expect(reply.reprompt).not.toBe("");
    }
  });

  it("does not give the same example twice in a session: each hint takes the next one, and a repeated fallback gets shorter", async () => {
    const { skill } = await setup();
    const welcome = await invoke(skill, launchRequest());
    expect(welcome.text).toContain("For example: is Bonk safe?");

    const first = await invoke(skill, intentRequest("AMAZON.FallbackIntent", {}, { attributes: welcome.attributes }));
    const second = await invoke(skill, intentRequest("AMAZON.FallbackIntent", {}, { attributes: first.attributes }));
    const said = [first.text, second.text];
    for (const text of said) {
      expect(text).toMatch(/^Sorry, I didn't catch that\. You could ask: .+\.$/);
      expect(text).not.toContain("is Bonk safe");
      expect(text).not.toContain("send the report");
    }
    expect(first.text).not.toBe(second.text);
  });

  it("starts each session somewhere else in the rotation", async () => {
    const starts = [0, 0.001, 0.002].map((value) => () => value);
    const welcomes: string[] = [];
    for (const random of starts) {
      const { skill } = await setup({ deps: { random } });
      welcomes.push((await invoke(skill, launchRequest())).text);
    }
    expect(new Set(welcomes).size).toBe(3);
  });

  it("says 'link my telegram' once in a session, not after every answer", async () => {
    const { skill } = await setup();
    const first = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: false }));
    expect(first.text).toContain("say: link my telegram.");
    const second = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { attributes: first.attributes }));
    expect(second.text).not.toContain("link my telegram");
    expect(second.text).toMatch(/Anything else\?$/);
  });

  it("fallback leaves what the session remembers alone, and only notes how far the examples have got", async () => {
    const { skill } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    const reply = await invoke(skill, intentRequest("AMAZON.FallbackIntent", {}, { attributes: asked.attributes }));
    expect(reply.attributes).toEqual({ ...asked.attributes, hintAt: expect.any(Number) });
  });

  it("an intent with no handler gets the same guidance instead of an error", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("SomeIntentAddedLater"));
    expect(reply.text).toContain("I didn't catch that");
    expect(reply.ended).toBe(false);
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

  it("names no token in its hints when it has no example from the CoinGecko API, or the provider fails", async () => {
    const broken = () => {
      throw new Error("boom");
    };
    for (const exampleTokens of [null, () => [], broken]) {
      const { skill } = await setup({ deps: { exampleTokens } });
      const welcome = await invoke(skill, launchRequest({ apl: true }));
      const help = await invoke(skill, intentRequest("AMAZON.HelpIntent"));
      const fallback = await invoke(skill, intentRequest("AMAZON.FallbackIntent"));
      const which = await invoke(skill, intentRequest("AskTokenIntent"));
      for (const reply of [welcome, help, fallback, which]) {
        expect(JSON.stringify(reply.envelope.response)).not.toMatch(/bonk|jupiter/i);
        expect(reply.ended).toBe(false);
      }
      expect(welcome.text).toContain("For example: what's in my wallet?");
      expect(which.text).toContain("Say its name or its ticker.");
    }
  });

  it("opens on a welcome card of its own on a screen, in place of Alexa's stock title page", async () => {
    const { skill } = await setup();
    const withScreen = await invoke(skill, launchRequest({ apl: true }));
    const apl = (withScreen.envelope.response.directives ?? []).filter((d) => d.type === "Alexa.Presentation.APL.RenderDocument");
    expect(apl).toHaveLength(1);
    expect((apl[0] as { datasources?: { card?: { title?: string } } }).datasources?.card?.title).toBe("Gecko Guard");

    const voiceOnly = await invoke(skill, launchRequest());
    expect((voiceOnly.envelope.response.directives ?? []).filter((d) => d.type === "Alexa.Presentation.APL.RenderDocument")).toHaveLength(0);
  });

  it("attaches a portfolio APL card, only on a screen-enabled device", async () => {
    const { phone, reports } = fakePhone();
    const { skill } = await setup({
      linked: true,
      deps: {
        phone: {
          ...phone,
          sendPortfolio: async () => ({ kind: "ok", totalUsd: 1_250, count: 2, top: [{ name: "BONK", valueUsd: 900 }] }),
        },
      },
    });
    const withScreen = await invoke(skill, intentRequest("PortfolioIntent", {}, { apl: true }));
    const directives = withScreen.envelope.response.directives ?? [];
    expect(directives).toHaveLength(1);
    const datasources = (directives[0] as { datasources?: { card?: { title?: string; stats?: unknown[] } } }).datasources;
    expect(datasources?.card?.title).toBe("Your wallet");
    expect(datasources?.card?.stats).toEqual([
      { label: "TOTAL VALUE", value: "$1.3K" },
      { label: "HOLDINGS", value: "2" },
    ]);

    const voiceOnly = await invoke(skill, intentRequest("PortfolioIntent"));
    expect(voiceOnly.envelope.response.directives ?? []).toHaveLength(0);
    expect(reports).toEqual([]);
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
    const pending = { pendingTrade: { side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "USD" } };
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

  it("attaches a verdict APL card only on a screen-enabled device", async () => {
    const { skill } = await setup();
    const withScreen = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true, apl: true }));
    const directives = withScreen.envelope.response.directives ?? [];
    expect(directives).toHaveLength(1);
    expect(directives[0]).toMatchObject({ type: "Alexa.Presentation.APL.RenderDocument" });
    const datasources = (directives[0] as { datasources?: { card?: { title?: string } } }).datasources;
    expect(datasources?.card?.title).toBe("Bonk");

    const voiceOnly = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(voiceOnly.envelope.response.directives ?? []).toHaveLength(0);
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
    await invoke(skill, intentRequest("AskTokenIntent", { token: matched("dog wif hat", "dogwifcoin", "dogwifhat") }));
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
  });

  it("on a screen, shows the code in the skill's own card with a QR code that opens the bot", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true, apl: true }));
    const apl = (reply.envelope.response.directives ?? []).filter((d) => d.type === "Alexa.Presentation.APL.RenderDocument");
    expect(apl).toHaveLength(1);
    const card = (apl[0] as { datasources?: { card?: { title?: string; subtitle?: string; pair?: { digits?: string[]; qr?: { path?: string } } } } }).datasources?.card;
    expect(card?.title).toBe("Link your Telegram");
    expect(card?.subtitle).toContain("@gecko_guard_test_bot");
    expect(card?.pair?.digits?.join("")).toBe("481516");
    expect(card?.pair?.qr?.path).toMatch(/^M\d+ \d+h/);
    // The Alexa app on a phone still gets the plain card.
    expect(reply.card?.content).toContain("/link 481516");
  });

  it("keeps listening after the code, even on a one-shot request, so the user can ask for it again", async () => {
    const { skill } = await setup();
    for (const newSession of [true, false]) {
      const reply = await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession }));
      expect(reply.ended).toBe(false);
      expect(reply.reprompt).toContain("say: what's the code");
      expect(reply.attributes["lastWasCode"]).toBe(true);
    }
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
  const buySlots = { amount: "500", currency: matched("dollars", "USD"), token: BONK };

  it("an unlinked user is asked to link first, and nothing is stored", async () => {
    const { skill, trades } = await setup();
    const reply = await invoke(skill, intentRequest("BuyIntent", buySlots));
    expect(reply.text).toBe("To buy or sell by voice, link your Telegram first. Say: link my telegram.");
    expect(reply.attributes).not.toHaveProperty("pendingTrade");
    expect(trades).toEqual([]);
  });

  it("reads the order back and waits for a yes; nothing is sent yet", async () => {
    const { skill, trades } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("BuyIntent", buySlots));
    expect(reply.text).toBe("You want to buy 500 dollars of bonk. Should I send it to your phone for approval?");
    expect(reply.ended).toBe(false);
    expect(reply.reprompt).toContain("Say yes to send it to your phone, or no to cancel.");
    expect(reply.attributes["pendingTrade"]).toEqual({ side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "USD" });
    expect(trades).toEqual([]);
  });

  it("yes sends the request to Telegram and says nothing was bought", async () => {
    const { skill, trades, guard } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("BuyIntent", buySlots));
    const reply = await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));
    expect(trades).toEqual([{ chatId: CHAT_ID, trade: { side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "USD" } }]);
    expect(reply.text).toContain("I've sent it to your Telegram.");
    expect(reply.text).toContain("nothing has been bought");
    expect(reply.attributes).not.toHaveProperty("pendingTrade");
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
    expect(reply.attributes).not.toHaveProperty("pendingTrade");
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
    const byAmount = await invoke(skill, intentRequest("SellIntent", { amount: "500", currency: matched("dollars", "USD"), token: BONK }));
    expect(byAmount.text).toBe("You want to sell 500 dollars of bonk. Should I send it to your phone for approval?");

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
      [{ amount: "0", currency: matched("dollars", "USD"), token: BONK }, "How much bonk do you want to buy?"],
      [{ amount: "500", currency: matched("dollars", "USD") }, "Which token do you want to buy?"],
      [{ amount: "500", currency: unmatched("euros"), token: BONK }, "I can take amounts in dollars, U S D C or SOL."],
      [{ amount: "5000000000", currency: matched("dollars", "USD"), token: BONK }, "That amount is too large for me."],
    ];
    for (const [slots, expected] of cases) {
      const reply = await invoke(skill, intentRequest("BuyIntent", slots));
      expect(reply.text).toContain(expected);
      expect(reply.attributes).not.toHaveProperty("pendingTrade");
      expect(reply.ended).toBe(false);
    }
    const sell = await invoke(skill, intentRequest("SellIntent", { token: BONK }));
    expect(sell.text).toContain("How much bonk do you want to sell?");
    expect(trades).toEqual([]);
  });
});

describe("staying in the conversation", () => {
  it("every answer in an open session leaves the microphone open with a reprompt", async () => {
    const { skill } = await setup({ linked: true });
    const open = { newSession: false };
    const turns = [
      intentRequest("AskTokenIntent", { token: BONK }, open),
      intentRequest("AMAZON.HelpIntent", {}, open),
      intentRequest("LinkAccountIntent", {}, open),
      intentRequest("RepeatCodeIntent", {}, open),
      intentRequest("SendReportIntent", { token: BONK }, open),
      intentRequest("PortfolioIntent", {}, open),
      intentRequest("AMAZON.RepeatIntent", {}, open),
      intentRequest("AMAZON.FallbackIntent", {}, open),
    ];
    for (const turn of turns) {
      const reply = await invoke(skill, turn);
      expect(reply.envelope.response.shouldEndSession, JSON.stringify(reply.text)).not.toBe(true);
      expect(reply.reprompt, JSON.stringify(reply.text)).not.toBe("");
    }
  });

  it("one-shot answers still close: a token, a sent report, the portfolio", async () => {
    const { skill } = await setup({ linked: true });
    const oneShot = { newSession: true };
    for (const turn of [
      intentRequest("AskTokenIntent", { token: BONK }, oneShot),
      intentRequest("SendReportIntent", { token: BONK }, oneShot),
      intentRequest("PortfolioIntent", {}, oneShot),
    ]) {
      expect((await invoke(skill, turn)).ended).toBe(true);
    }
  });

  it("the transcript that failed live now works turn by turn in one session", async () => {
    const grass = async (query: string) => (query === "grass" ? found({ name: "Grass", symbol: "GRASS" }, "grass") : notFound(query));
    const { skill, linker, reports } = await setup({ lookup: grass });

    const welcome = await invoke(skill, launchRequest());
    expect(welcome.ended).toBe(false);

    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("grass token") }, { attributes: welcome.attributes }));
    expect(asked.text).toMatch(/^Grass looks low risk\./);
    // The welcome already said how to link; it is not said again after every answer.
    expect(welcome.text).toContain("say: link my telegram.");
    expect(asked.text).not.toContain("link my telegram");
    expect(asked.text).toMatch(/Anything else\?$/);
    expect(asked.ended).toBe(false);

    const code = await invoke(skill, intentRequest("LinkAccountIntent", {}, { attributes: asked.attributes }));
    expect(code.text).toContain("481516");
    expect(code.ended).toBe(false);

    const again = await invoke(skill, intentRequest("RepeatCodeIntent", {}, { attributes: code.attributes }));
    expect(again.text).toMatch(/^The code is 481516\./);
    expect(again.ended).toBe(false);

    // The user sends /link 481516 to the bot. The report they could not get earlier arrives by itself.
    expect(await linker.redeemCode("481516", CHAT_ID)).toEqual({ ok: true });
    await vi.waitFor(() => expect(reports).toHaveLength(1));

    const sent = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("grass") }, { attributes: again.attributes }));
    expect(sent.text).toBe("I've sent the full grass report to your Telegram. Anything else?");
    expect(reports).toHaveLength(2);
    expect(reports.every((r) => r.chatId === CHAT_ID && r.report.check.facts.symbol === "GRASS")).toBe(true);

    const more = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("pengu token", "pudgy-penguins", "pudgy penguins") }, { attributes: sent.attributes }));
    expect(more.ended).toBe(false);
    expect(more.text).toContain("couldn't find a Solana token called pudgy penguins");
  });
});

describe("repeat", () => {
  it("says the last answer again, word for word, and keeps listening", async () => {
    const { skill, guard } = await setup();
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    const reply = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes: asked.attributes }));
    expect(reply.ssml).toBe(asked.ssml);
    expect(reply.reprompt).toBe(asked.reprompt);
    expect(reply.ended).toBe(false);
    // A repeat is a replay, not a second lookup.
    expect(guard.queries).toEqual(["bonk"]);
  });

  it("repeats a trade read-back without losing the pending order", async () => {
    const { skill, trades } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("BuyIntent", { amount: "500", currency: matched("dollars", "USD"), token: BONK }));
    const reply = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toBe("You want to buy 500 dollars of bonk. Should I send it to your phone for approval?");
    expect(reply.attributes["pendingTrade"]).toEqual(asked.attributes["pendingTrade"]);
    expect(trades).toEqual([]);
  });

  it("after a fallback, still repeats the last real answer", async () => {
    const { skill } = await setup();
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    const lost = await invoke(skill, intentRequest("AMAZON.FallbackIntent", {}, { attributes: asked.attributes }));
    const reply = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes: lost.attributes }));
    expect(reply.ssml).toBe(asked.ssml);
  });

  it("with nothing said yet, says so and suggests a question", async () => {
    const { skill } = await setup();
    for (const attributes of [{}, { lastSpeech: 42 }, { lastSpeech: "" }]) {
      const reply = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes }));
      expect(reply.text).toBe("There's nothing to repeat yet. You can ask: is Bonk safe?");
      expect(reply.ended).toBe(false);
    }
  });

  it("escapes what it stores, so a token name cannot inject markup on the way back", async () => {
    const { skill } = await setup({ lookup: async () => found({ name: "A&B <b>", symbol: "AB" }) });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    const reply = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes: asked.attributes }));
    expect(reply.ssml).toBe(asked.ssml);
    expect(reply.ssml).not.toMatch(/<(?!\/?(say-as|break)\b)/);
  });
});

describe("hearing the pairing code again", () => {
  it.each(["RepeatCodeIntent", "AMAZON.RepeatIntent"])("%s re-reads the same code while it is valid, without issuing a new one", async (intent) => {
    const t = testClock();
    const { skill, linker } = await setup({ now: t.now, codes: ["481516", "999999"] });
    const first = await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    t.advance(3 * MINUTE);
    const reply = await invoke(skill, intentRequest(intent, {}, { attributes: first.attributes }));

    expect(reply.ssml.match(/<say-as interpret-as="digits">481516<\/say-as>/g)).toHaveLength(2);
    expect(reply.text).toMatch(/^The code is 481516\. Again, 481516\./);
    expect(reply.text).toContain("It works for about 7 more minutes.");
    expect(reply.text).not.toContain("999999");
    expect(reply.card?.content).toContain("/link 481516");
    expect(reply.ended).toBe(false);
    // The original code is still the live one, and it still links.
    expect(linker.liveCode(TEST_USER_ID)?.code).toBe("481516");
    expect(await linker.redeemCode("481516", CHAT_ID)).toEqual({ ok: true });
  });

  it("can be asked many times without running into the limit on new codes", async () => {
    const { skill } = await setup();
    let last = await invoke(skill, intentRequest("LinkAccountIntent"));
    for (let i = 0; i < 12; i++) {
      last = await invoke(skill, intentRequest("RepeatCodeIntent", {}, { attributes: last.attributes }));
      expect(last.text).toMatch(/^The code is 481516\./);
    }
  });

  it("works in a new session too: 'Alexa, ask Gecko Guard what's the code'", async () => {
    const { skill } = await setup({ codes: ["481516", "999999"] });
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    const reply = await invoke(skill, intentRequest("RepeatCodeIntent", {}, { newSession: true }));
    expect(reply.text).toMatch(/^The code is 481516\./);
    expect(reply.ended).toBe(false);
  });

  it("says one minute, not zero, when the code is about to run out", async () => {
    const t = testClock();
    const { skill } = await setup({ now: t.now });
    const first = await invoke(skill, intentRequest("LinkAccountIntent"));
    t.advance(9 * MINUTE + 50_000);
    const reply = await invoke(skill, intentRequest("RepeatCodeIntent", {}, { attributes: first.attributes }));
    expect(reply.text).toContain("It works for about 1 more minute.");
  });

  it.each(["RepeatCodeIntent", "AMAZON.RepeatIntent"])("%s gives a new code once the old one has expired, and says why", async (intent) => {
    const t = testClock();
    const { skill, linker } = await setup({ now: t.now, codes: ["481516", "999999"] });
    const first = await invoke(skill, intentRequest("LinkAccountIntent"));
    t.advance(11 * MINUTE);
    const reply = await invoke(skill, intentRequest(intent, {}, { attributes: first.attributes }));
    expect(reply.text).toMatch(/^That code has run out\. Here is a new one\. /);
    expect(reply.text).toContain("then the code 999999.");
    expect(reply.text).not.toContain("481516");
    expect(reply.ended).toBe(false);
    expect(await linker.redeemCode("481516", CHAT_ID)).toMatchObject({ ok: false });
    expect(await linker.redeemCode("999999", CHAT_ID)).toEqual({ ok: true });
  });

  it("once the code has been used, says the account is linked instead of reading a dead code", async () => {
    const { skill, linker } = await setup({ codes: ["481516", "999999"] });
    const first = await invoke(skill, intentRequest("LinkAccountIntent"));
    await linker.redeemCode("481516", CHAT_ID);
    for (const intent of ["RepeatCodeIntent", "AMAZON.RepeatIntent"]) {
      const reply = await invoke(skill, intentRequest(intent, {}, { attributes: first.attributes }));
      expect(reply.text).toBe("Your Telegram is already linked, so you don't need a code. Anything else?");
      expect(reply.ssml).not.toContain("say-as");
    }
    expect(linker.liveCode(TEST_USER_ID)).toBeNull();
  });

  it("asked for a code that was never given, issues one", async () => {
    const { skill } = await setup();
    const reply = await invoke(skill, intentRequest("RepeatCodeIntent", {}, { newSession: true }));
    expect(reply.text).toMatch(/^Open the Gecko Guard bot in Telegram and send: slash link, then the code 481516\./);
    expect(reply.ended).toBe(false);
  });

  it("a later answer stops 'repeat' from meaning the code", async () => {
    const { skill } = await setup();
    const code = await invoke(skill, intentRequest("LinkAccountIntent"));
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { attributes: code.attributes }));
    expect(asked.attributes).not.toHaveProperty("lastWasCode");
    const reply = await invoke(skill, intentRequest("AMAZON.RepeatIntent", {}, { attributes: asked.attributes }));
    expect(reply.ssml).toBe(asked.ssml);
  });
});

describe("SendReportIntent", () => {
  it("sends the report for the token named in the request", async () => {
    const { skill, guard, reports } = await setup({ linked: true });
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toBe("I've sent the full bonk report to your Telegram.");
    expect(reply.ended).toBe(true);
    expect(guard.queries).toEqual(["bonk"]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ chatId: CHAT_ID, report: { query: "bonk" } });
  });

  it("with no token named, sends the last one discussed in this session", async () => {
    const lookup = async (query: string) => (query === "grass" ? found({ name: "Grass", symbol: "GRASS" }, "grass") : notFound(query));
    const { skill, reports } = await setup({ linked: true, lookup });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("grass token") }));
    expect(asked.attributes["lastToken"]).toMatchObject({ spoken: "grass" });
    const reply = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
    expect(reply.text).toBe("I've sent the full grass report to your Telegram. Anything else?");
    expect(reports).toHaveLength(2);
    expect(reports[1]?.report.check.facts.symbol).toBe("GRASS");
  });

  it("'the report' or 'that' heard in the {token} slot names no token: the last one discussed is sent, and the words are never looked up", async () => {
    const { skill, guard, reports } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    for (const heard of [unmatched("the report"), unmatched("that"), unmatched("the full report"), matched("the report", "ethena", "ethena")]) {
      guard.queries.length = 0;
      const reply = await invoke(skill, intentRequest("SendReportIntent", { token: heard }, { attributes: asked.attributes }));
      expect(reply.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
      expect(guard.queries).toEqual(["bonk"]);
    }
    expect(reports).toHaveLength(5);
  });

  it("an unmatched token keeps its name when Alexa heard the words around it too", async () => {
    const { skill, guard } = await setup({ linked: true, lookup: notFound });
    for (const [heard, queries] of [["the grass report", ["grass"]], ["moo deng", ["moo deng", "moodeng"]], ["a. i. x. b. t.", ["aixbt"]], ["the full pengu coin report", ["pengu", "pengucoin"]]] as const) {
      guard.queries.length = 0;
      await invoke(skill, intentRequest("SendReportIntent", { token: unmatched(heard) }, { newSession: true }));
      expect(guard.queries, heard).toEqual(queries);
    }
  });

  it("a token named in the request wins over the last one discussed", async () => {
    const { skill, guard } = await setup({ linked: true });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    guard.queries.length = 0;
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: matched("dog wif hat", "dogwifcoin", "dogwifhat") }, { attributes: asked.attributes }));
    expect(guard.queries).toEqual(["wif"]);
    expect(reply.attributes["lastToken"]).toMatchObject({ display: "WIF" });
  });

  it("in a new session, falls back to the token this account asked about a moment ago", async () => {
    const t = testClock();
    const { skill, reports } = await setup({ linked: true, now: t.now });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    t.advance(4 * MINUTE);
    const reply = await invoke(skill, intentRequest("SendReportIntent", {}, { newSession: true }));
    expect(reply.text).toBe("I've sent the full bonk report to your Telegram.");
    expect(reports).toHaveLength(2);
  });

  it("does not reach for a token asked about long ago, or by a different account", async () => {
    const t = testClock();
    const { skill, store, reports } = await setup({ linked: true, now: t.now });
    await store.link({ alexaUserId: "amzn1.ask.account.OTHER", chatId: 99, linkedAt: "2026-12-04T16:00:00.000Z" });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    reports.length = 0;

    const other = await invoke(skill, intentRequest("SendReportIntent", {}, { newSession: true, userId: "amzn1.ask.account.OTHER" }));
    expect(other.text).toContain("Which token's report should I send?");
    t.advance(11 * MINUTE);
    const late = await invoke(skill, intentRequest("SendReportIntent", {}, { newSession: true }));
    expect(late.text).toBe("Which token's report should I send? Say, for example: send the Bonk report to my telegram.");
    expect(late.ended).toBe(false);
    expect(reports).toEqual([]);
  });

  it("an unlinked user is told how to link, and nothing is looked up or sent", async () => {
    const { skill, guard, reports } = await setup();
    const bare = await invoke(skill, intentRequest("SendReportIntent", {}, { newSession: true }));
    expect(bare.text).toBe("Your Telegram isn't linked yet. Say: link my telegram, and I'll give you a code.");
    expect(bare.ended).toBe(false);
    expect(bare.reprompt).toContain("Say link my telegram");

    const named = await invoke(skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    expect(named.text).toContain("Your Telegram isn't linked yet. Say: link my telegram");
    expect(named.text).toContain("the bonk report arrives on its own");
    expect(guard.queries).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("sees a link made in Telegram a moment ago: nothing about linking is cached between requests", async () => {
    const { skill, linker, store, reports } = await setup();
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    expect(asked.text).toContain("say: link my telegram");
    const code = await invoke(skill, intentRequest("LinkAccountIntent", {}, { attributes: asked.attributes }));

    await linker.redeemCode("481516", CHAT_ID);
    const linked = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: code.attributes }));
    expect(linked.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    expect(reports.at(-1)?.chatId).toBe(CHAT_ID);

    // And the other way: unlinked in Telegram, the very next request knows.
    await store.unlinkChat(CHAT_ID);
    const unlinked = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: linked.attributes }));
    expect(unlinked.text).toContain("Your Telegram isn't linked yet.");
  });

  it("says the ranked list went too when the name is shared", async () => {
    const shared = { ...(found() as Extract<LookupResult, { kind: "assessed" }>), ranked: [{}, {}, {}] as never };
    const { skill } = await setup({ linked: true, lookup: async () => shared });
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toBe("I've sent the full bonk report and the ranked list to your Telegram.");
  });

  it("says so when the token cannot be found, and sends nothing", async () => {
    const { skill, reports, notFound: sentNotFound } = await setup({ linked: true, lookup: notFound });
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: unmatched("zzzz") }, { newSession: true }));
    expect(reply.text).toContain("I couldn't find a Solana token called zzzz.");
    expect([reports, sentNotFound]).toEqual([[], []]);
  });

  it("is honest about delivery: on its way while unconfirmed, and an apology when it fails", async () => {
    const base = fakePhone();
    const slow = await setup({ linked: true, deps: { deliveryGraceMs: 15, phone: { ...base.phone, sendReport: () => sleep(200) } } });
    expect((await invoke(slow.skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }))).text).toBe(
      "The full bonk report is on its way to your Telegram.",
    );
    const failing = await setup({
      linked: true,
      deps: { phone: { ...base.phone, sendReport: async () => {
        throw new Error("403: bot was blocked by the user");
      } } },
    });
    const failed = await invoke(failing.skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    expect(failed.text).toBe("I couldn't send the report to your Telegram just now.");
  });

  it("past the voice deadline, answers in time and finishes the report on Telegram", async () => {
    const { skill, reports } = await setup({
      linked: true,
      deps: { deadlineMs: 40 },
      lookup: async () => {
        await sleep(200);
        return found();
      },
    });
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toBe("Checking bonk is taking longer than usual. I'll send the full report to your Telegram as soon as it's ready.");
    expect(reports).toEqual([]);
    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 2_000 });
  });

  it("explains a data-source problem in plain words", async () => {
    const { skill } = await setup({
      linked: true,
      lookup: async () => {
        throw new CoinGeckoError("429 too many requests", "rate_limit", 429);
      },
    });
    const reply = await invoke(skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    expect(reply.text).toBe("I'm getting a lot of requests right now. Please try again in a minute.");
  });

  it("ignores a remembered token that is not shaped like one", async () => {
    const { skill, guard } = await setup({ linked: true });
    for (const lastToken of ["bonk", { queries: [], spoken: "x", display: "X" }, { queries: ["a".repeat(500)], spoken: "x", display: "X" }, { queries: [7], spoken: "x", display: "X" }]) {
      const reply = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: { lastToken } }));
      expect(reply.text).toContain("Which token's report should I send?");
    }
    expect(guard.queries).toEqual([]);
  });

  it("a whole 'send the report' sentence that Alexa filed under AskTokenIntent's {token} is still a send request", async () => {
    const lookup = async (query: string) => (query === "grass" ? found({ name: "Grass", symbol: "GRASS" }, "grass") : found());
    const { skill, guard, reports } = await setup({ linked: true, lookup });
    const sentence = "i have connected to gecko guard in telegram send the grass report to my telegram";
    const named = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched(sentence) }, { newSession: true }));
    expect(named.text).toBe("I've sent the full grass report to your Telegram.");
    expect(guard.queries).toEqual(["grass"]);

    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }));
    guard.queries.length = 0;
    const last = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("send the report to my telegram") }, { attributes: asked.attributes }));
    expect(last.text).toBe("I've sent the full bonk report to your Telegram. Anything else?");
    expect(reports).toHaveLength(3);
  });
});

describe("a report asked for before linking arrives once the account is linked", () => {
  it("sends the report for the token an unlinked user asked about, to the chat that redeemed their code", async () => {
    const { skill, linker, reports } = await setup();
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    expect(reports).toEqual([]);

    expect(await linker.redeemCode("481516", CHAT_ID)).toEqual({ ok: true });
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toMatchObject({ chatId: CHAT_ID, report: { query: "bonk" } });
  });

  it("also covers 'send the report' said while unlinked", async () => {
    const { skill, linker, reports } = await setup();
    await invoke(skill, intentRequest("SendReportIntent", { token: BONK }, { newSession: true }));
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    await linker.redeemCode("481516", CHAT_ID);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
  });

  it("sends it once: linking again does not send it again", async () => {
    const { skill, linker, reports } = await setup({ codes: ["481516", "999999"] });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    await linker.redeemCode("481516", CHAT_ID);
    await vi.waitFor(() => expect(reports).toHaveLength(1));

    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    await linker.redeemCode("999999", CHAT_ID);
    await sleep(30);
    expect(reports).toHaveLength(1);
  });

  it("sends nothing when the request is more than ten minutes old", async () => {
    const t = testClock();
    const { skill, linker, reports, guard } = await setup({ now: t.now });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    t.advance(10 * MINUTE + 1);
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    guard.queries.length = 0;
    await linker.redeemCode("481516", CHAT_ID);
    await sleep(30);
    expect(reports).toEqual([]);
    expect(guard.queries).toEqual([]);
  });

  it("sends nothing when the user was already linked and got the report at the time", async () => {
    const { skill, linker, reports } = await setup({ linked: true });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    expect(reports).toHaveLength(1);
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    await linker.redeemCode("481516", 99);
    await sleep(30);
    expect(reports).toHaveLength(1);
  });

  it("only the account that asked gets it: someone else linking receives nothing", async () => {
    const OTHER = "amzn1.ask.account.OTHER";
    const { skill, linker, reports } = await setup({ codes: ["111111", "222222"] });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true, userId: OTHER }));
    expect(await linker.redeemCode("111111", 99)).toEqual({ ok: true });
    await sleep(30);
    expect(await linker.chatFor(OTHER)).toBe(99);
    expect(reports).toEqual([]);
  });

  it("sends nothing for a token that was not found", async () => {
    const { skill, linker, reports, notFound: sentNotFound } = await setup({ lookup: notFound });
    await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("zzzz") }, { newSession: true }));
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    await linker.redeemCode("481516", CHAT_ID);
    await sleep(30);
    expect([reports, sentNotFound]).toEqual([[], []]);
  });

  it("a failed lookup after linking is swallowed: the link still succeeds and nothing is thrown", async () => {
    let calls = 0;
    const { skill, linker, reports, problems } = await setup({
      lookup: async () => {
        if (++calls > 1) throw new CoinGeckoError("timed out", "timeout");
        return found();
      },
    });
    await invoke(skill, intentRequest("AskTokenIntent", { token: BONK }, { newSession: true }));
    await invoke(skill, intentRequest("LinkAccountIntent", {}, { newSession: true }));
    expect(await linker.redeemCode("481516", CHAT_ID)).toEqual({ ok: true });
    await sleep(30);
    expect(await linker.chatFor(TEST_USER_ID)).toBe(CHAT_ID);
    expect([reports, problems]).toEqual([[], []]);
  });
});

describe("token names with a filler word", () => {
  it.each([
    ["grass token", ["grass", "grasstoken"]],
    ["the grass token", ["grass", "grasstoken"]],
    ["pengu coin", ["pengu", "pengucoin"]],
    ["token grass", ["grass", "tokengrass"]],
    ["coin called bonk", ["bonk"]],
    ["the token named moo deng", ["moo deng", "moodeng"]],
  ])("%s is looked up as its name first", async (heard, queries) => {
    const { skill, guard } = await setup({ lookup: notFound });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched(heard) }));
    expect(guard.queries).toEqual(queries);
    expect(reply.text).toContain(`called ${queries[0]}.`);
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
    const linker = new AccountLinker(store, { generate: () => "481516" });
    const skill = createAlexaSkill({ guard, linker, phone });
    return { skill, sent, stack, store, linker };
  }

  it("PEPE: says how many tokens share the name, describes the most established one, and sends the card plus the ranked list", async () => {
    const { skill, sent, stack } = await replaySetup();
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("pepe", "pepe") }, { newSession: true }));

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

  it("PEPE asked before linking: after /link the same card and ranked list arrive on their own, and 'send it to my phone' sends them again", async () => {
    const { skill, sent, stack, store, linker } = await replaySetup();
    await store.unlinkChat(CHAT_ID);

    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("pepe", "pepe") }));
    expect(asked.text).toMatch(/looks medium risk\..* For the full report on your phone, say: link my telegram\. Anything else\?$/);
    const code = await invoke(skill, intentRequest("LinkAccountIntent", {}, { attributes: asked.attributes }));
    expect(sent).toEqual([]);

    expect(await linker.redeemCode("481516", CHAT_ID)).toEqual({ ok: true });
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 2_000 });
    expect(sent[0]?.text).toMatch(/^🎙 <i>You asked Alexa about pepe<\/i>\n\n🟡 <b>Pepe on SOL \(PEPE\)<\/b>/);
    expect(sent[0]?.text).toContain(`<code>${MINTS.pepeTop}</code>`);
    expect(sent[1]?.text).toContain('Solana tokens called "pepe"');
    expect(sent.every((m) => m.chatId === CHAT_ID)).toBe(true);

    const again = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: code.attributes }));
    expect(again.text).toBe("I've sent the full pepe report and the ranked list to your Telegram. Anything else?");
    expect(sent).toHaveLength(4);
    expect(sent[2]?.text).toBe(sent[0]?.text);
    expect(stack.replay.misses).toEqual([]);
  });

  it("a trade request arrives as a Telegram message that says nothing was bought and approval comes later", async () => {
    const { skill, sent } = await replaySetup();
    const asked = await invoke(skill, intentRequest("BuyIntent", { amount: "500", currency: matched("dollars", "USD"), token: matched("bonk", "bonk") }));
    await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: asked.attributes }));

    expect(sent).toHaveLength(1);
    const text = sent[0]?.text ?? "";
    expect(text).toContain("<b>Trade request: Buy $500 of BONK</b>");
    expect(text).toContain("Nothing has been bought.");
    expect(text).toContain("Approving trades with a wallet isn't switched on for this bot");
    const markup = sent[0]?.options["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    expect(markup.inline_keyboard.flat()).toEqual([{ text: "Check BONK first", callback_data: "q:bonk" }]);
  });
});
