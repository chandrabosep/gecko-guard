import type { BotFullInfo, Update } from "grammy/types";
import { beforeAll, describe, expect, it } from "vitest";
import { createBot } from "../src/bot/bot.js";
import { byteLength } from "../src/bot/callbacks.js";
import { BUY_COMING_SOON, DATA_FOOTER } from "../src/bot/messages.js";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinIndex } from "../src/coingecko/coinIndex.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { TokenResolver } from "../src/resolve/resolver.js";
import { GeckoGuard } from "../src/service.js";
import { createReplayStack, MINTS } from "./helpers/replay.js";

/**
 * The whole bot, offline: Telegram updates go in through grammY, outgoing
 * API calls are captured, and CoinGecko data comes from the recorded
 * responses. No Anthropic key, so this is the regex + template path.
 */

interface Sent {
  method: string;
  payload: Record<string, unknown>;
}

const BOT_INFO = {
  id: 42,
  is_bot: true,
  first_name: "Gecko Guard",
  username: "gecko_guard_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as BotFullInfo;

function harness(guard: GeckoGuard, options: { linker?: AccountLinker; chatType?: "private" | "group" } = {}) {
  const sent: Sent[] = [];
  const bot = createBot({ token: "42:TEST-TOKEN-NOT-REAL", guard, botInfo: BOT_INFO, ...(options.linker ? { linker: options.linker } : {}) });
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload: payload as Record<string, unknown> });
    const result = method === "sendMessage" ? { message_id: sent.length, date: 0, chat: { id: 1, type: "private" } } : true;
    return { ok: true, result } as never;
  });
  let updateId = 0;
  const from = { id: 7, is_bot: false, first_name: "Ada" };
  const chat = options.chatType === "group" ? { id: -1007, type: "group" as const, title: "Friends" } : { id: 7, type: "private" as const, first_name: "Ada" };

  const text = async (body: string) => {
    sent.length = 0;
    const isCommand = body.startsWith("/");
    const update = {
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: 0,
        chat,
        from,
        text: body,
        ...(isCommand ? { entities: [{ type: "bot_command", offset: 0, length: body.split(" ")[0]!.length }] } : {}),
      },
    } as Update;
    await bot.handleUpdate(update);
    return sent.filter((s) => s.method === "sendMessage");
  };

  const tap = async (data: string) => {
    sent.length = 0;
    const update = {
      update_id: ++updateId,
      callback_query: { id: String(updateId), from, chat_instance: "x", data, message: { message_id: 1, date: 0, chat, from: BOT_INFO, text: "x" } },
    } as Update;
    await bot.handleUpdate(update);
    return [...sent];
  };

  return { text, tap, sent };
}

type Button = { text: string; callback_data?: string };
function buttonsOf(message: Sent | undefined): Button[] {
  const markup = message?.payload["reply_markup"] as { inline_keyboard?: Button[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}
const bodyOf = (message: Sent | undefined) => String(message?.payload["text"] ?? "");

describe("bot end to end on recorded data (no Anthropic key)", () => {
  const stack = createReplayStack();
  const guard = new GeckoGuard({ client: stack.client, resolver: stack.resolver, llm: null, now: stack.now });
  const h = harness(guard);

  it("/start greets and gives examples", async () => {
    const [reply] = await h.text("/start");
    expect(bodyOf(reply)).toContain("Hi Ada!");
    expect(bodyOf(reply)).toContain("Gecko Guard");
    expect(bodyOf(reply)).toContain("/check PEPE");
    expect(reply?.payload["parse_mode"]).toBe("HTML");
  });

  it("/help explains the colours, and a command produces exactly one reply", async () => {
    const replies = await h.text("/help");
    expect(replies).toHaveLength(1);
    expect(bodyOf(replies[0])).toContain("What the colours mean");
  });

  it("an unknown command gets the help text rather than a token lookup", async () => {
    const replies = await h.text("/wen");
    expect(replies).toHaveLength(1);
    expect(bodyOf(replies[0])).toContain("How to use Gecko Guard");
  });

  it("/check with no token asks for one", async () => {
    const [reply] = await h.text("/check");
    expect(bodyOf(reply)).toContain("Which token?");
  });

  describe("/check PEPE", () => {
    let reply: Sent | undefined;
    beforeAll(async () => {
      [reply] = await h.text("/check PEPE");
    });

    it("answers with a verdict card for the most established PEPE", () => {
      const body = bodyOf(reply);
      expect(body).toContain("🟡 <b>Pepe on SOL (PEPE)</b> · Be careful");
      expect(body).toContain(`<code>${MINTS.pepeTop}</code>`);
      expect(body).toContain("💧 Liquidity (money available to trade): $129.7K");
      expect(body).toContain("👥 Holders: 24,630");
      expect(body).toContain("Listed on CoinGecko: Yes ✅ (rank #3,547)");
      expect(body).toContain("Creator can make new tokens: No ✅");
      expect(body).toContain("Age: at least 2 years");
    });

    it("warns that other tokens share the name", () => {
      expect(bodyOf(reply)).toMatch(/\d+ other Solana tokens also use the name "pepe"/);
      expect(bodyOf(reply)).toContain("9 coins with this ticker on other blockchains");
    });

    it("carries the attribution footer, with link previews off", () => {
      expect(bodyOf(reply).endsWith(DATA_FOOTER)).toBe(true);
      expect(reply?.payload["link_preview_options"]).toEqual({ is_disabled: true });
    });

    it("has the three buttons, each within 64 bytes", () => {
      const buttons = buttonsOf(reply);
      expect(buttons.map((b) => b.text)).toEqual(["Explain more", "Show other tokens with this name", "Buy (coming soon)"]);
      expect(buttons.map((b) => b.callback_data)).toEqual([`more:${MINTS.pepeTop}`, "alt:pepe", `buy:${MINTS.pepeTop}`]);
      for (const b of buttons) expect(byteLength(b.callback_data ?? "")).toBeLessThanOrEqual(64);
    });

    it("fits in one Telegram message", () => {
      expect(bodyOf(reply).length).toBeLessThan(4096);
    });
  });

  it('"Show other tokens with this name" lists ranked candidates with addresses', async () => {
    const sent = await h.tap("alt:pepe");
    expect(sent[0]?.method).toBe("answerCallbackQuery");
    const list = sent.find((s) => s.method === "sendMessage");
    const body = bodyOf(list);
    expect(body).toContain('Solana tokens called "pepe"');
    expect(body).toContain(`<b>1. Pepe on SOL (PEPE)</b> · ✅ listed on CoinGecko`);
    expect(body).toContain(`<code>${MINTS.pepeTop}</code>`);
    expect(body).toContain(`<code>${MINTS.pepeMintable}</code>`);
    expect(body).toContain("🚩 creator can create unlimited tokens");
    expect(body).toMatch(/and \d+ more tokens with this name/);
    expect(body.endsWith(DATA_FOOTER)).toBe(true);
    expect(body.length).toBeLessThan(4096);
    const buttons = buttonsOf(list);
    expect(buttons).toHaveLength(8);
    expect(buttons[0]?.callback_data).toBe(`chk:${MINTS.pepeTop}`);
    for (const b of buttons) expect(byteLength(b.callback_data ?? "")).toBeLessThanOrEqual(64);
  });

  it("tapping the fake PEPE's address shows a RED card", async () => {
    const sent = await h.tap(`chk:${MINTS.pepeFake}`);
    const body = bodyOf(sent.find((s) => s.method === "sendMessage"));
    expect(body).toContain("🔴 <b>Pepe</b> · High risk");
    expect(body).toContain("Liquidity (money available to trade): $84.82");
    expect(body).toContain("👥 Holders: 43");
    expect(body).toContain("Top 10 wallets hold: 99.99%");
    expect(body).toContain("Creator can make new tokens: Unknown");
    expect(body).toContain("Listed on CoinGecko: No");
    expect(body.endsWith(DATA_FOOTER)).toBe(true);
  });

  it('"Explain more" lists every check with its source field', async () => {
    const sent = await h.tap(`more:${MINTS.bonk}`);
    const messages = sent.filter((s) => s.method === "sendMessage");
    const all = messages.map(bodyOf).join("\n");
    expect(all).toContain("<b>Bonk</b> · full check");
    expect(all).toContain("[coins/{id}: public_notice]");
    expect(all).toContain("[onchain token: total_reserve_in_usd]");
    expect(all).toContain("[token info: mint_authority]");
    expect(all).toContain("About this token (from CoinGecko)");
    expect(bodyOf(messages.at(-1)).endsWith(DATA_FOOTER)).toBe(true);
    for (const m of messages) expect(bodyOf(m).length).toBeLessThanOrEqual(4096);
  });

  it('"Buy" replies "coming soon" and sends nothing else', async () => {
    const sent = await h.tap(`buy:${MINTS.bonk}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "answerCallbackQuery", payload: { text: BUY_COMING_SOON, show_alert: true } });
    expect(BUY_COMING_SOON.toLowerCase()).toContain("coming soon");
  });

  it("free text is parsed into an intent: a question about a token gets a card", async () => {
    const [reply] = await h.text("is PEPE safe?");
    expect(bodyOf(reply)).toContain("<b>Pepe on SOL (PEPE)</b>");
  });

  it("a pasted address is checked directly, with no look-alike warning", async () => {
    const [reply] = await h.text(MINTS.bonk);
    const body = bodyOf(reply);
    expect(body).toContain("🟡 <b>Bonk</b> · Be careful");
    expect(body).toContain("BonkDAO treasury was drained");
    expect(body).not.toContain("other Solana token");
    expect(buttonsOf(reply).map((b) => b.text)).toEqual(["Explain more", "Buy (coming soon)"]);
  });

  it("buy, sell and portfolio requests say they arrive in the next phase", async () => {
    for (const [message, expected] of [
      ["buy 1 SOL of BONK", "Buying arrives in the next phase"],
      ["sell half my WIF", "Selling arrives in the next phase"],
      ["show my portfolio", "Showing your portfolio arrives in the next phase"],
    ] as const) {
      const [reply] = await h.text(message);
      expect(bodyOf(reply)).toContain(expected);
      expect(bodyOf(reply)).toContain("Nothing was bought or sold");
    }
  });

  it("never needed an unrecorded request", () => {
    expect(stack.replay.misses).toEqual([]);
  });
});

describe("linking Alexa from Telegram", () => {
  const ALEXA_USER = "amzn1.ask.account.TESTUSER";

  function linked() {
    const stack = createReplayStack();
    const guard = new GeckoGuard({ client: stack.client, resolver: stack.resolver, llm: null, now: stack.now });
    const linker = new AccountLinker(new MemoryLinkStore(), { generate: () => "481516" });
    return { guard, linker };
  }

  it("/link with the code Alexa read out links this chat, and says how to undo it", async () => {
    const { guard, linker } = linked();
    const h = harness(guard, { linker });
    linker.issueCode(ALEXA_USER);
    const replies = await h.text("/link 481516");
    expect(replies).toHaveLength(1);
    expect(bodyOf(replies[0])).toContain("Alexa is linked to this chat.");
    expect(bodyOf(replies[0])).toContain("Alexa can never move your money.");
    expect(bodyOf(replies[0])).toContain("/unlink");
    expect(await linker.chatFor(ALEXA_USER)).toBe(7);
  });

  it("/link tells whoever is listening which Alexa account was linked to which chat; a wrong code tells no one", async () => {
    const { guard, linker } = linked();
    const h = harness(guard, { linker });
    const seen: Array<{ alexaUserId: string; chatId: number }> = [];
    linker.onLinked((link) => void seen.push(link));
    linker.issueCode(ALEXA_USER);
    await h.text("/link 000000");
    await h.text("/link 481516");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen).toEqual([{ alexaUserId: ALEXA_USER, chatId: 7 }]);
  });

  it("accepts the code with a space in the middle, and through a /start deep link", async () => {
    const first = linked();
    first.linker.issueCode(ALEXA_USER);
    expect(bodyOf((await harness(first.guard, { linker: first.linker }).text("/link 481 516"))[0])).toContain("Alexa is linked");

    const second = linked();
    second.linker.issueCode(ALEXA_USER);
    expect(bodyOf((await harness(second.guard, { linker: second.linker }).text("/start link_481516"))[0])).toContain("Alexa is linked");
    expect(await second.linker.chatFor(ALEXA_USER)).toBe(7);
  });

  it("a code works once", async () => {
    const { guard, linker } = linked();
    const h = harness(guard, { linker });
    linker.issueCode(ALEXA_USER);
    await h.text("/link 481516");
    const [again] = await h.text("/link 481516");
    expect(bodyOf(again)).toContain("That code isn't valid.");
    expect(bodyOf(again)).toContain("Each code works once.");
  });

  it("a wrong code links nothing, and repeated wrong codes lock the chat out", async () => {
    const { guard, linker } = linked();
    const h = harness(guard, { linker });
    linker.issueCode(ALEXA_USER);
    for (const attempt of ["/link 000000", "/link 12345", "/link hello", "/link 999999", "/link 111111"]) {
      expect(bodyOf((await h.text(attempt))[0])).toContain("That code isn't valid.");
    }
    expect(bodyOf((await h.text("/link 481516"))[0])).toContain("Too many wrong codes");
    expect(await linker.chatFor(ALEXA_USER)).toBeNull();
  });

  it("/link with no code explains the steps", async () => {
    const { guard, linker } = linked();
    const [reply] = await harness(guard, { linker }).text("/link");
    expect(bodyOf(reply)).toContain("Connect Alexa to this chat");
    expect(bodyOf(reply)).toContain("/link 123456");
    expect(bodyOf(reply)).toContain("lasts 10 minutes");
  });

  it("refuses to link a group chat, and does not use up the code", async () => {
    const { guard, linker } = linked();
    linker.issueCode(ALEXA_USER);
    const [reply] = await harness(guard, { linker, chatType: "group" }).text("/link 481516");
    expect(bodyOf(reply)).toContain("private chat");
    expect(await linker.chatFor(ALEXA_USER)).toBeNull();
    expect(await linker.redeemCode("481516", 7)).toEqual({ ok: true });
  });

  it("/unlink disconnects, and says so when there was nothing to disconnect", async () => {
    const { guard, linker } = linked();
    const h = harness(guard, { linker });
    linker.issueCode(ALEXA_USER);
    await h.text("/link 481516");
    expect(bodyOf((await h.text("/unlink"))[0])).toContain("Alexa is no longer linked to this chat.");
    expect(await linker.chatFor(ALEXA_USER)).toBeNull();
    expect(bodyOf((await h.text("/unlink"))[0])).toContain("No Alexa is linked to this chat.");
  });

  it("without a linker, /link and /unlink say the feature is off instead of failing", async () => {
    const { guard } = linked();
    const h = harness(guard);
    expect(bodyOf((await h.text("/link 481516"))[0])).toContain("isn't switched on");
    expect(bodyOf((await h.text("/unlink"))[0])).toContain("isn't switched on");
  });

  it("/help mentions the Alexa commands", async () => {
    const { guard, linker } = linked();
    const [reply] = await harness(guard, { linker }).text("/help");
    expect(bodyOf(reply)).toContain("/link");
    expect(bodyOf(reply)).toContain("/unlink");
  });
});

describe("bot error handling", () => {
  function guardWith(fetchImpl: typeof fetch): GeckoGuard {
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl, maxRetries: 0 });
    const coinIndex = new CoinIndex(() => client.getCoinsList());
    return new GeckoGuard({ client, resolver: new TokenResolver(client, coinIndex), llm: null });
  }

  it("tells the user when a token has no data, without inventing a report", async () => {
    const h = harness(guardWith(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
    const [reply] = await h.text(MINTS.bonk);
    expect(bodyOf(reply)).toContain("couldn't find any trading data for that address");
    expect(bodyOf(reply)).not.toContain("🟢");
  });

  it("explains a data-source problem in plain words when the API key is rejected", async () => {
    const h = harness(guardWith(async () => new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 })));
    const [reply] = await h.text(`/check ${MINTS.bonk}`);
    expect(bodyOf(reply)).toContain("setup problem on my side");
    expect(bodyOf(reply)).not.toContain("invalid api key");
  });

  it("says so when a name matches nothing", async () => {
    const h = harness(
      guardWith(async (input) => {
        const url = String(input);
        if (url.includes("/coins/list")) return new Response("[]", { status: 200 });
        return new Response(JSON.stringify({ data: [], included: [] }), { status: 200 });
      }),
    );
    const [reply] = await h.text("/check zzzznotatoken");
    expect(bodyOf(reply)).toContain('couldn\'t find a Solana token called "zzzznotatoken"');
  });
});
