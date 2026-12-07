import type { Response } from "ask-sdk-model";
import { describe, expect, it } from "vitest";
import type { PhoneNotifier, PhoneReport } from "../src/alexa/phone.js";
import { createAlexaSkill, type AlexaSkillDeps } from "../src/alexa/skill.js";
import { countForms, SLOT_FORM_RE } from "../src/alexa/tokenHints.js";
import { DYNAMIC_ENTITY_LIMIT, dynamicEntitiesDirective, TRENDING_MAX_AGE_MS, TRENDING_TTL_MS, TrendingEntities, type TrendingToken } from "../src/alexa/trending.js";
import type { VoiceTrade } from "../src/alexa/voice.js";
import { CoinIndex } from "../src/coingecko/coinIndex.js";
import { baseTokensOfPools } from "../src/coingecko/normalize.js";
import type { RawPoolListResponse } from "../src/coingecko/types.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { templateExplanation } from "../src/llm/explain.js";
import { isMintAddress } from "../src/resolve/classify.js";
import { assessRisk } from "../src/risk/engine.js";
import { tokenLabel, type Assessed, type LookupResult, type TokenCheck } from "../src/service.js";
import { dynamicMatch, intentRequest, invoke, launchRequest, matched, sessionEndedRequest, TEST_SKILL_ID, TEST_USER_ID, unmatched } from "./helpers/alexa.js";
import { healthyFacts } from "./helpers/facts.js";

/**
 * Trending tokens as Alexa dynamic entities: the directive, the cache that
 * keeps it ready, when the skill attaches it, and how a slot that Alexa
 * resolved through it is looked up. The tokens are synthetic examples.
 */

const QEPE: TrendingToken = { mint: "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump", symbol: "QEPE", name: "Quantum Pepe" };
const JESUS: TrendingToken = { mint: "4nudep46jxo3zfFX17dtVGDSrw2PGGHuVioxXLbypump", symbol: "Jesus", name: "So Did Jesus" };
const TRUMP: TrendingToken = { mint: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", symbol: "TRUMP", name: "OFFICIAL TRUMP" };
const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const CHAT_ID = 7;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A valid-looking mint address for token number `i`. */
const mintOf = (i: number): string => `Test${BASE58.charAt(Math.floor(i / 58))}${BASE58.charAt(i % 58)}`.padEnd(44, "A");

function manyTokens(count: number): TrendingToken[] {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  return Array.from({ length: count }, (_, i) => ({
    mint: mintOf(i),
    symbol: `ko${letters.charAt(i % 26)}${letters.charAt(Math.floor(i / 26))}`,
    name: `Koala${letters.charAt(i % 26).toUpperCase()}${letters.charAt(Math.floor(i / 26))} Finance`,
  }));
}

describe("baseTokensOfPools", () => {
  const SOL = "So11111111111111111111111111111111111111112";
  const res: RawPoolListResponse = {
    data: [
      { id: "solana_pool1", type: "pool", attributes: {}, relationships: { base_token: { data: { id: `solana_${QEPE.mint}`, type: "token" } }, quote_token: { data: { id: `solana_${SOL}`, type: "token" } } } },
      { id: "solana_pool2", type: "pool", attributes: {}, relationships: { base_token: { data: { id: `solana_${TRUMP.mint}`, type: "token" } }, quote_token: { data: { id: `solana_${SOL}`, type: "token" } } } },
      // The same token again in another pool, a pool with no base token, and a token missing from `included`.
      { id: "solana_pool3", type: "pool", attributes: {}, relationships: { base_token: { data: { id: `solana_${QEPE.mint}`, type: "token" } } } },
      { id: "solana_pool4", type: "pool", attributes: {} },
      { id: "solana_pool5", type: "pool", attributes: {}, relationships: { base_token: { data: { id: `solana_${JESUS.mint}`, type: "token" } } } },
    ],
    included: [
      { id: `solana_${QEPE.mint}`, type: "token", attributes: { address: QEPE.mint, name: "Quantum Pepe", symbol: "QEPE", coingecko_coin_id: null } },
      { id: `solana_${TRUMP.mint}`, type: "token", attributes: { address: TRUMP.mint, name: "OFFICIAL TRUMP", symbol: "TRUMP", coingecko_coin_id: "official-trump" } },
      { id: `solana_${SOL}`, type: "token", attributes: { address: SOL, name: "Wrapped SOL", symbol: "SOL", coingecko_coin_id: "wrapped-solana" } },
    ],
  };

  it("returns each pool's base token once, in list order, and never the quote side", () => {
    expect(baseTokensOfPools(res)).toEqual([
      expect.objectContaining({ mint: QEPE.mint, name: "Quantum Pepe", symbol: "QEPE", coingeckoCoinId: null }),
      expect.objectContaining({ mint: TRUMP.mint, name: "OFFICIAL TRUMP", symbol: "TRUMP", coingeckoCoinId: "official-trump" }),
      expect.objectContaining({ mint: JESUS.mint, name: null, symbol: null, coingeckoCoinId: null }),
    ]);
    expect(baseTokensOfPools({})).toEqual([]);
  });
});

describe("CoinIndex.symbolOf", () => {
  it("gives the ticker of a coin id on any chain, and nothing before the list has loaded", () => {
    const index = new CoinIndex(async () => []);
    expect(index.symbolOf("dogwifcoin")).toBeUndefined();
    index.load([
      { id: "dogwifcoin", symbol: "wif", name: "dogwifhat", platforms: { solana: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" } },
      { id: "solana", symbol: "sol", name: "Solana", platforms: {} },
      { id: "no-symbol", symbol: " ", name: "Nameless", platforms: {} },
    ]);
    expect(index.symbolOf("dogwifcoin")).toBe("wif");
    expect(index.symbolOf("solana")).toBe("sol");
    expect(index.symbolOf("no-symbol")).toBeUndefined();
    expect(index.symbolOf("DOGWIFCOIN")).toBeUndefined();
  });
});

describe("dynamicEntitiesDirective", () => {
  it("is a Dialog.UpdateDynamicEntities REPLACE for the TOKEN slot type, with the mint as each value's id", () => {
    expect(dynamicEntitiesDirective([QEPE, TRUMP])).toEqual({
      type: "Dialog.UpdateDynamicEntities",
      updateBehavior: "REPLACE",
      types: [
        {
          name: "TOKEN",
          values: [
            { id: TRUMP.mint, name: { value: "official trump", synonyms: ["trump", "official trump coin", "official trump token", "trump coin"] } },
            { id: QEPE.mint, name: { value: "quantum pepe", synonyms: ["qepe", "quantum pepe coin", "quantum pepe token", "qepe coin"] } },
          ],
        },
      ],
    });
  });

  it.each([20, 40, 150])("stays within Alexa's limit of 100 values plus synonyms for %i trending tokens", (count) => {
    const directive = dynamicEntitiesDirective(manyTokens(count));
    const values = directive?.types?.[0]?.values ?? [];
    expect(countForms(values)).toBeLessThanOrEqual(DYNAMIC_ENTITY_LIMIT);
    expect(countForms(values)).toBe(100);
    expect(values).toHaveLength(Math.min(count, 100));
    // The most trending tokens are the ones kept.
    expect(values.map((v) => v.id).sort()).toEqual(manyTokens(Math.min(count, 100)).map((t) => t.mint).sort());
    for (const value of values) {
      expect(isMintAddress(value.id ?? "")).toBe(true);
      for (const form of [value.name.value, ...(value.name.synonyms ?? [])]) {
        expect(form).toMatch(SLOT_FORM_RE);
        expect(form.length).toBeLessThanOrEqual(140);
      }
    }
    const forms = values.flatMap((v) => [v.name.value, ...(v.name.synonyms ?? [])]);
    expect(new Set(forms).size).toBe(forms.length);
  });

  it("gives 20 tokens five spoken forms each", () => {
    const values = dynamicEntitiesDirective(manyTokens(20))?.types?.[0]?.values ?? [];
    expect(values.map((v) => 1 + (v.name.synonyms?.length ?? 0))).toEqual(Array.from({ length: 20 }, () => 5));
  });

  it("leaves out anything that is not a mint address, cannot be said, or should not be said", () => {
    const directive = dynamicEntitiesDirective([
      { mint: "not-a-mint", symbol: "BAD", name: "Bad Id" },
      { mint: mintOf(1), symbol: "机遇", name: "危机就是转机" },
      { mint: mintOf(2), symbol: "NIO", name: "Nigga Its Over" },
      QEPE,
    ]);
    expect(directive?.types?.[0]?.values.map((v) => v.id)).toEqual([QEPE.mint]);
    expect(dynamicEntitiesDirective([])).toBeNull();
    expect(dynamicEntitiesDirective([{ mint: mintOf(1), symbol: null, name: null }])).toBeNull();
  });
});

/** A fetch the test resolves by hand, so "still fetching" is a state it can hold. */
function manualFetch() {
  const pending: Array<{ resolve: (tokens: TrendingToken[]) => void; reject: (err: Error) => void }> = [];
  return {
    calls: () => pending.length,
    fetchTokens: () => new Promise<TrendingToken[]>((resolve, reject) => pending.push({ resolve, reject })),
    resolveLast: (tokens: TrendingToken[]) => pending.at(-1)?.resolve(tokens),
    rejectLast: (message: string) => pending.at(-1)?.reject(new Error(message)),
  };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("TrendingEntities", () => {
  it("cold: gives nothing, starts one fetch in the background, and has the list afterwards", async () => {
    const source = manualFetch();
    const trending = new TrendingEntities({ fetchTokens: source.fetchTokens });
    expect(trending.directive()).toBeNull();
    expect(trending.directive()).toBeNull();
    expect(source.calls()).toBe(1);
    expect(trending.token(QEPE.mint)).toBeUndefined();

    source.resolveLast([QEPE, TRUMP]);
    await settle();
    expect(trending.directive()).toEqual(dynamicEntitiesDirective([QEPE, TRUMP]));
    expect(trending.token(QEPE.mint)).toEqual(QEPE);
    expect(source.calls()).toBe(1);
  });

  it("serves the cached list for 15 minutes without fetching again", async () => {
    let now = 1_800_000_000_000;
    let fetches = 0;
    const trending = new TrendingEntities({ fetchTokens: async () => (fetches++, [QEPE]), now: () => now });
    expect(TRENDING_TTL_MS).toBe(15 * 60_000);
    await expect(trending.refresh()).resolves.toBe(true);
    now += TRENDING_TTL_MS - 1;
    expect(trending.directive()).not.toBeNull();
    await settle();
    expect(fetches).toBe(1);
  });

  it("past 15 minutes: still serves the old list while a new one is fetched, then serves the new one", async () => {
    let now = 1_800_000_000_000;
    let list = [QEPE];
    let fetches = 0;
    const trending = new TrendingEntities({ fetchTokens: async () => (fetches++, list), now: () => now });
    await trending.refresh();
    list = [JESUS];
    now += TRENDING_TTL_MS;
    expect(trending.directive()?.types?.[0]?.values.map((v) => v.id)).toEqual([QEPE.mint]);
    await settle();
    expect(fetches).toBe(2);
    expect(trending.directive()?.types?.[0]?.values.map((v) => v.id)).toEqual([JESUS.mint]);
    expect(trending.token(QEPE.mint)).toBeUndefined();
  });

  it("a list too old to be today's is not sent", async () => {
    let now = 1_800_000_000_000;
    const source = manualFetch();
    const trending = new TrendingEntities({ fetchTokens: source.fetchTokens, now: () => now });
    const first = trending.refresh();
    source.resolveLast([QEPE]);
    await first;
    now += TRENDING_MAX_AGE_MS;
    expect(trending.directive()).toBeNull();
    expect(source.calls()).toBe(2);
  });

  it("a failed fetch never throws, keeps the previous list, and is not retried for a minute", async () => {
    let now = 1_800_000_000_000;
    let fail = false;
    let fetches = 0;
    const warnings: string[] = [];
    const logger = { debug: () => undefined, info: () => undefined, warn: (message: string) => void warnings.push(message), error: () => undefined };
    const trending = new TrendingEntities({
      fetchTokens: async () => {
        fetches++;
        if (fail) throw new Error("Coingecko is down");
        return [QEPE];
      },
      now: () => now,
      logger,
    });
    await trending.refresh();
    fail = true;
    now += TRENDING_TTL_MS;
    expect(trending.directive()).not.toBeNull();
    await settle();
    expect(fetches).toBe(2);
    expect(warnings).toEqual(["alexa: could not refresh trending tokens"]);

    now += 30_000;
    expect(trending.directive()?.types?.[0]?.values.map((v) => v.id)).toEqual([QEPE.mint]);
    await settle();
    expect(fetches).toBe(2);
    now += 30_000;
    trending.directive();
    await settle();
    expect(fetches).toBe(3);
    await expect(trending.refresh()).resolves.toBe(false);
  });

  it("an empty trending list is remembered as 'nothing to send'", async () => {
    let fetches = 0;
    const trending = new TrendingEntities({ fetchTokens: async () => (fetches++, []) });
    await trending.refresh();
    expect(trending.directive()).toBeNull();
    await settle();
    expect(fetches).toBe(1);
  });
});

// ------------------------------------------------------------------ the skill

function assessed(name: string, symbol: string, mint: string): Assessed {
  const facts = healthyFacts({ name, symbol, mint });
  return { facts, report: assessRisk(facts) };
}

interface SetupOptions {
  trending?: AlexaSkillDeps["trending"];
  tickerOf?: AlexaSkillDeps["tickerOf"];
  linked?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const store = new MemoryLinkStore();
  if (options.linked) await store.link({ alexaUserId: TEST_USER_ID, chatId: CHAT_ID, linkedAt: "2026-12-05T10:00:00.000Z" });
  const linker = new AccountLinker(store, { generate: () => "481516" });
  const queries: string[] = [];
  const guard = {
    lookup: async (query: string): Promise<LookupResult> => {
      queries.push(query);
      // An address names one token; a name goes through the resolver and comes back with the query.
      if (isMintAddress(query)) return { kind: "assessed", assessed: assessed("Quantum Pepe", "QEPE", query), query: null, ranked: [], otherChainCount: 0, notes: [] };
      return { kind: "assessed", assessed: assessed("Bonk", "BONK", BONK_MINT), query, ranked: [], otherChainCount: 0, notes: [] };
    },
    explain: async (a: Assessed): Promise<TokenCheck> => ({
      ...a,
      explanation: { text: templateExplanation({ tokenLabel: tokenLabel(a.facts), report: a.report }), source: "template" },
    }),
  };
  const reports: PhoneReport[] = [];
  const trades: VoiceTrade[] = [];
  const phone: PhoneNotifier = {
    sendAnswer: async () => undefined,
    sendReport: async (_chatId, report) => void reports.push(report),
    sendNotFound: async () => undefined,
    sendProblem: async () => undefined,
    sendTradeProposal: async (_chatId, trade) => void trades.push(trade),
  };
  const skill = createAlexaSkill({
    guard,
    linker,
    phone,
    skillId: TEST_SKILL_ID,
    ...(options.trending !== undefined ? { trending: options.trending } : {}),
    ...(options.tickerOf ? { tickerOf: options.tickerOf } : {}),
  });
  return { skill, queries, reports, trades };
}

async function warm(tokens: TrendingToken[] = [QEPE, TRUMP]) {
  let fetches = 0;
  const trending = new TrendingEntities({ fetchTokens: async () => (fetches++, tokens) });
  await trending.refresh();
  return { trending, fetches: () => fetches };
}

const directivesOf = (response: Response) => response.directives ?? [];

describe("the skill sends trending tokens as dynamic entities", () => {
  it("on LaunchRequest, beside the usual welcome", async () => {
    const { trending } = await warm();
    const { skill } = await setup({ trending });
    const reply = await invoke(skill, launchRequest());
    expect(reply.text).toContain("Welcome to Gecko Guard.");
    expect(reply.ended).toBe(false);
    expect(directivesOf(reply.envelope.response)).toEqual([dynamicEntitiesDirective([QEPE, TRUMP])]);
    const [directive] = directivesOf(reply.envelope.response);
    expect(directive).toMatchObject({ type: "Dialog.UpdateDynamicEntities", updateBehavior: "REPLACE", types: [{ name: "TOKEN" }] });
  });

  it("on the first request of a session that starts with a question (a one-shot), which still ends the session", async () => {
    const { trending } = await warm();
    const { skill } = await setup({ trending });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }, { newSession: true }));
    expect(reply.text).toMatch(/^Bonk looks low risk\./);
    expect(reply.ended).toBe(true);
    expect(directivesOf(reply.envelope.response)).toEqual([dynamicEntitiesDirective([QEPE, TRUMP])]);
  });

  it("not on later requests of the same session", async () => {
    const { trending } = await warm();
    const { skill } = await setup({ trending });
    const welcome = await invoke(skill, launchRequest());
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("bonk", "bonk") }, { attributes: welcome.attributes }));
    expect(asked.text).toMatch(/^Bonk looks low risk\./);
    expect(directivesOf(asked.envelope.response)).toEqual([]);
    const help = await invoke(skill, intentRequest("AMAZON.HelpIntent", {}, { attributes: asked.attributes }));
    expect(directivesOf(help.envelope.response)).toEqual([]);
  });

  it("not on a SessionEndedRequest, which cannot carry directives", async () => {
    const { trending } = await warm();
    const { skill } = await setup({ trending });
    const reply = await invoke(skill, sessionEndedRequest("USER_INITIATED", { newSession: true }));
    expect(directivesOf(reply.envelope.response)).toEqual([]);
  });

  it("cold cache: answers at once without the directive, and has it for the next session", async () => {
    const source = manualFetch();
    const trending = new TrendingEntities({ fetchTokens: source.fetchTokens });
    const { skill } = await setup({ trending });

    // The fetch is never resolved during this request: the response must not wait for it.
    const first = await invoke(skill, launchRequest());
    expect(first.text).toContain("Welcome to Gecko Guard.");
    expect(directivesOf(first.envelope.response)).toEqual([]);
    expect(source.calls()).toBe(1);

    const stillCold = await invoke(skill, intentRequest("AskTokenIntent", { token: unmatched("grass") }, { newSession: true }));
    expect(stillCold.text).toMatch(/looks low risk/);
    expect(directivesOf(stillCold.envelope.response)).toEqual([]);
    expect(source.calls()).toBe(1);

    source.resolveLast([QEPE]);
    await settle();
    const next = await invoke(skill, launchRequest());
    expect(directivesOf(next.envelope.response)).toEqual([dynamicEntitiesDirective([QEPE])]);
  });

  it("a fetch that fails costs nothing but the directive", async () => {
    const trending = new TrendingEntities({
      fetchTokens: async () => {
        throw new Error("Coingecko is down");
      },
    });
    const { skill } = await setup({ trending });
    const reply = await invoke(skill, launchRequest());
    expect(reply.text).toContain("Welcome to Gecko Guard.");
    expect(directivesOf(reply.envelope.response)).toEqual([]);
  });

  it("a directive source that throws does not break the response", async () => {
    const { skill } = await setup({
      trending: {
        directive: () => {
          throw new Error("boom");
        },
        token: () => undefined,
      },
    });
    const reply = await invoke(skill, launchRequest());
    expect(reply.text).toContain("Welcome to Gecko Guard.");
    expect(directivesOf(reply.envelope.response)).toEqual([]);
  });

  it("sends nothing when the skill was built without trending tokens", async () => {
    for (const trending of [undefined, null]) {
      const { skill } = await setup({ trending });
      const reply = await invoke(skill, launchRequest());
      expect(reply.envelope.response.directives).toBeUndefined();
    }
  });
});

describe("a slot resolved through a dynamic entity is looked up by its mint address", () => {
  const authorities = (envelope: ReturnType<typeof intentRequest>) =>
    ((envelope.request as unknown as { intent: { slots: { token: { resolutions: { resolutionsPerAuthority: Array<{ authority: string }> } } } } }).intent.slots.token.resolutions.resolutionsPerAuthority).map(
      (a) => a.authority,
    );

  it("the test envelope has the two authorities Alexa sends", () => {
    expect(authorities(intentRequest("AskTokenIntent", { token: dynamicMatch("quantum pepe", QEPE.mint) }))).toEqual([
      `amzn1.er-authority.echo-sdk.${TEST_SKILL_ID}.TOKEN`,
      `amzn1.er-authority.echo-sdk.dynamic.${TEST_SKILL_ID}.TOKEN`,
    ]);
  });

  it("asks the service for that exact token, not for the name", async () => {
    const { trending } = await warm();
    const { skill, queries, reports } = await setup({ trending, linked: true });
    const reply = await invoke(skill, intentRequest("AskTokenIntent", { token: dynamicMatch("quantum pepe", QEPE.mint) }));
    expect(queries).toEqual([QEPE.mint]);
    expect(reply.text).toMatch(/^Quantum Pepe looks low risk\./);
    // The address is for looking up, never for saying.
    expect(reply.text).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.check.facts.mint).toBe(QEPE.mint);
  });

  it("wins over the interaction model's own match for the same words", async () => {
    const { trending } = await warm();
    const { skill, queries } = await setup({ trending, tickerOf: (id) => (id === "pepe" ? "pepe" : undefined) });
    await invoke(skill, intentRequest("AskTokenIntent", { token: dynamicMatch("quantum pepe", QEPE.mint, "quantum pepe", { id: "pepe", name: "pepe" }) }));
    expect(queries).toEqual([QEPE.mint]);
  });

  it("falls back to the interaction model's match when no dynamic entity matched", async () => {
    const { trending } = await warm();
    const { skill, queries } = await setup({ trending, tickerOf: (id) => (id === "dogwifcoin" ? "wif" : undefined) });
    await invoke(skill, intentRequest("AskTokenIntent", { token: { heard: "dog wif hat", match: { id: "dogwifcoin", name: "dogwifhat" }, dynamic: null } }));
    expect(queries).toEqual(["wif"]);
  });

  it("falls back to the words as heard when neither matched", async () => {
    const { trending } = await warm();
    const { skill, queries } = await setup({ trending });
    await invoke(skill, intentRequest("AskTokenIntent", { token: { heard: "moo deng", match: null, dynamic: null } }));
    expect(queries).toEqual(["moo deng"]);
  });

  it("remembers the token by address, so 'send the report' sends that token's report", async () => {
    const { trending } = await warm();
    const { skill, queries, reports } = await setup({ trending, linked: true });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: dynamicMatch("quantum pepe", QEPE.mint) }));
    expect(asked.attributes["lastToken"]).toEqual({ queries: [QEPE.mint], spoken: "quantum pepe", display: "QEPE" });
    const sent = await invoke(skill, intentRequest("SendReportIntent", {}, { attributes: asked.attributes }));
    expect(sent.text).toContain("I've sent the full quantum pepe report to your Telegram.");
    expect(queries).toEqual([QEPE.mint, QEPE.mint]);
    expect(reports).toHaveLength(2);
  });

  it("a trade request carries the address to look up and the ticker to show", async () => {
    const { trending } = await warm();
    const { skill, trades } = await setup({ trending, linked: true });
    const order = await invoke(skill, intentRequest("BuyIntent", { amount: "500", currency: matched("dollars", "USD"), token: dynamicMatch("quantum pepe", QEPE.mint) }));
    expect(order.text).toBe("You want to buy 500 dollars of quantum pepe. Should I send it to your phone for approval?");
    await invoke(skill, intentRequest("AMAZON.YesIntent", {}, { attributes: order.attributes }));
    expect(trades).toEqual([{ side: "buy", tokenSpoken: "quantum pepe", tokenDisplay: "QEPE", tokenQuery: QEPE.mint, amount: 500, unit: "USD" }]);
  });

  it("still works when the token has dropped out of the cached list: the name stands in for the ticker", async () => {
    const { trending } = await warm([TRUMP]);
    const { skill, queries } = await setup({ trending });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: dynamicMatch("quantum pepe", QEPE.mint) }));
    expect(queries).toEqual([QEPE.mint]);
    expect(asked.attributes["lastToken"]).toEqual({ queries: [QEPE.mint], spoken: "quantum pepe", display: "quantum pepe" });
  });
});

describe("a slot resolved through the interaction model's generated values", () => {
  const tickerOf = (id: string) => ({ dogwifcoin: "wif", "jupiter-exchange-solana": "jup", "infinity-gaming": "$inf8" })[id];

  it("a Coingecko coin id is looked up by its ticker, so look-alikes are still counted", async () => {
    const { skill, queries } = await setup({ tickerOf });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("dog with hat", "dogwifcoin", "dogwifhat") }));
    expect(queries).toEqual(["wif"]);
    expect(asked.attributes["lastToken"]).toEqual({ queries: ["wif"], spoken: "dogwifhat", display: "WIF" });
    await invoke(skill, intentRequest("AskTokenIntent", { token: matched("jupiter", "jupiter-exchange-solana") }));
    await invoke(skill, intentRequest("AskTokenIntent", { token: matched("infinity gaming", "infinity-gaming") }));
    expect(queries).toEqual(["wif", "jup", "inf8"]);
  });

  it("a mint address as the id (a token Coingecko does not list) is looked up directly", async () => {
    const { skill, queries } = await setup({ tickerOf });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("so did jesus", JESUS.mint) }));
    expect(queries).toEqual([JESUS.mint]);
    expect(asked.attributes["lastToken"]).toEqual({ queries: [JESUS.mint], spoken: "so did jesus", display: "so did jesus" });
  });

  it("a coin id the coin list does not know (or no coin list yet) is looked up by the value's own name", async () => {
    const { skill, queries } = await setup({ tickerOf });
    await invoke(skill, intentRequest("AskTokenIntent", { token: matched("pudgy penguin", "pudgy-penguins", "pudgy penguins") }));
    expect(queries).toEqual(["pudgy penguins"]);
    const bare = await setup();
    await invoke(bare.skill, intentRequest("AskTokenIntent", { token: matched("dog with hat", "dogwifcoin", "dogwifhat") }));
    expect(bare.queries).toEqual(["dogwifhat"]);
  });

  it("a ticker in capitals as the id (a model built before the values were generated) still works", async () => {
    const { skill, queries } = await setup({ tickerOf });
    const asked = await invoke(skill, intentRequest("AskTokenIntent", { token: matched("dog wif hat", "WIF", "dogwifhat") }));
    expect(queries).toEqual(["wif"]);
    expect(asked.attributes["lastToken"]).toEqual({ queries: ["wif"], spoken: "dogwifhat", display: "WIF" });
  });
});
