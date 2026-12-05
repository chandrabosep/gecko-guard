import type { BotFullInfo, Update } from "grammy/types";
import { describe, expect, it } from "vitest";
import type { AgentAnswer, AskOptions } from "../src/agent/agent.js";
import { createBot, BOT_COMMANDS } from "../src/bot/bot.js";
import { byteLength } from "../src/bot/callbacks.js";
import { GeckoGuard } from "../src/service.js";
import { createReplayStack, MINTS } from "./helpers/replay.js";
import { signTransaction, testWallet, toBase64 } from "./helpers/solana.js";
import { BASE_URL, SCAM_MINT, tokenInLink, tradingStack, type TradingStackOptions } from "./helpers/trading.js";

/**
 * The bot with wallets and trading switched on, offline. Telegram updates go in
 * through grammY and every outgoing API call is captured. Token checks use the
 * recorded CoinGecko data; Jupiter and the RPC node are stand-ins.
 */

interface Sent {
  method: string;
  payload: Record<string, unknown>;
}
type Button = { text: string; url?: string; callback_data?: string };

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

function harness(options: TradingStackOptions & { chatType?: "private" | "group"; agent?: { ask: (options: AskOptions) => Promise<AgentAnswer> } } = {}) {
  const replay = createReplayStack();
  const guard = new GeckoGuard({ client: replay.client, resolver: replay.resolver, llm: null, now: replay.now });
  const stack = tradingStack(options);
  const sent: Sent[] = [];
  const bot = createBot({ token: "42:TEST-TOKEN-NOT-REAL", guard, botInfo: BOT_INFO, desk: stack.desk, ...(options.agent ? { agent: options.agent as never } : {}) });
  bot.api.config.use(async (_prev, method, payload) => {
    sent.push({ method, payload: payload as Record<string, unknown> });
    // Message ids count the messages sent since the last incoming update: the first is 501.
    const result = method === "sendMessage" ? { message_id: 500 + sent.filter((s) => s.method === "sendMessage").length, date: 0, chat: { id: 7, type: "private" } } : true;
    return { ok: true, result } as never;
  });
  let updateId = 0;
  const from = { id: 7, is_bot: false, first_name: "Ada", username: "ada_l" };
  const chat = options.chatType === "group" ? { id: -1007, type: "group" as const, title: "Friends" } : { id: 7, type: "private" as const, first_name: "Ada" };

  const text = async (body: string) => {
    await stack.ready;
    sent.length = 0;
    const isCommand = body.startsWith("/");
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: 0,
        chat,
        from,
        text: body,
        ...(isCommand ? { entities: [{ type: "bot_command", offset: 0, length: body.split(" ")[0]!.length }] } : {}),
      },
    } as Update);
    return sent.filter((s) => s.method === "sendMessage");
  };
  const tap = async (data: string, messageId = 1, fromChat: typeof chat = chat) => {
    sent.length = 0;
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: { id: String(updateId), from, chat_instance: "x", data, message: { message_id: messageId, date: 0, chat: fromChat, from: BOT_INFO, text: "x" } },
    } as Update);
    return [...sent];
  };
  return { ...stack, text, tap, sent };
}

const bodyOf = (message: Sent | undefined) => String(message?.payload["text"] ?? "");
function buttons(message: Sent | undefined): Button[] {
  const markup = message?.payload["reply_markup"] as { inline_keyboard?: Button[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}
const callbackOf = (message: Sent | undefined, label: RegExp) => buttons(message).find((b) => label.test(b.text))?.callback_data ?? "";

describe("/wallet", () => {
  it("with no wallet, sends connect buttons that open our page inside Phantom or Solflare", async () => {
    const h = harness({ wallet: "none" });
    const [reply] = await h.text("/wallet");
    expect(bodyOf(reply)).toContain("Connect your wallet");
    expect(bodyOf(reply)).toContain("It is not a transaction and costs nothing");
    expect(bodyOf(reply)).toContain("never sees your keys");
    expect(bodyOf(reply)).toContain("/wallet &lt;address&gt;");

    const [phantom, solflare] = buttons(reply);
    expect(phantom?.text).toBe("Open in Phantom");
    expect(solflare?.text).toBe("Open in Solflare");
    // Telegram only accepts https links on a button.
    expect(phantom?.url).toMatch(/^https:\/\/phantom\.com\/ul\/browse\/https%3A%2F%2Fgecko\.example%2Fw%2Fconnect%3Ft%3D[\w-]+\?ref=https%3A%2F%2Fgecko\.example$/);
    expect(solflare?.url).toMatch(/^https:\/\/solflare\.com\/ul\/v1\/browse\/https%3A%2F%2Fgecko\.example%2Fw%2Fconnect%3Ft%3D/);
    // Both lead to the same one-time link, made for this chat and named after its owner.
    const token = tokenInLink(phantom?.url);
    expect(tokenInLink(solflare?.url)).toBe(token);
    expect(h.connector?.describe(token)).toMatchObject({ label: "@ada_l" });
  });

  it("connecting through the link announces the wallet in the chat", async () => {
    const h = harness({ wallet: "none" });
    const [reply] = await h.text("/wallet");
    const token = tokenInLink(buttons(reply)[0]?.url);
    const wallet = testWallet();
    const challenge = h.connector!.challenge(token, wallet.address);
    if (!challenge.ok) throw new Error("no challenge");
    h.sent.length = 0;
    expect((await h.connector!.verify(token, wallet.address, wallet.sign(new TextEncoder().encode(challenge.message)))).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const announced = h.sent.find((s) => s.method === "sendMessage");
    expect(announced?.payload["chat_id"]).toBe(7);
    expect(bodyOf(announced)).toContain("Wallet connected");
    expect(bodyOf(announced)).toContain(`<code>${wallet.address}</code>`);
    expect(await h.wallets.get(7)).toMatchObject({ address: wallet.address, mode: "signed" });
  });

  it("with a wallet, shows it and how it was linked", async () => {
    const h = harness();
    const [reply] = await h.text("/wallet");
    expect(bodyOf(reply)).toContain(`<code>${h.wallet.address}</code>`);
    expect(bodyOf(reply)).toContain("Connected and verified");
    expect(bodyOf(reply)).toContain("I never have your keys");
    expect(buttons(reply).map((b) => b.text)).toEqual(["Show portfolio", "Connect a different wallet", "Disconnect"]);
  });

  it("/wallet <address> watches an address: portfolio yes, trading no", async () => {
    const h = harness({ wallet: "none" });
    const watched = testWallet().address;
    const [reply] = await h.text(`/wallet ${watched}`);
    expect(bodyOf(reply)).toContain("Watching this wallet");
    expect(bodyOf(reply)).toContain("can't prepare trades for it");
    expect(await h.wallets.get(7)).toMatchObject({ address: watched, mode: "watch" });

    const [trade] = await h.text("buy $5 of BONK");
    expect(bodyOf(trade)).toContain("watch-only, so I can't prepare trades");
    expect(buttons(trade).map((b) => b.text)).toEqual(["Open in Phantom", "Open in Solflare"]);
    expect(h.calls.orders).toEqual([]);
  });

  it("typing the address of an already verified wallet does not downgrade it", async () => {
    const h = harness();
    await h.text(`/wallet ${h.wallet.address}`);
    expect((await h.wallets.get(7))?.mode).toBe("signed");
  });

  it("refuses something that is not an address, and disconnects on request", async () => {
    const h = harness();
    expect(bodyOf((await h.text("/wallet hello"))[0])).toContain("doesn't look like a Solana wallet address");
    expect((await h.wallets.get(7))?.address).toBe(h.wallet.address);
    expect(bodyOf((await h.text("/wallet disconnect"))[0])).toContain("disconnected from this chat");
    expect(await h.wallets.get(7)).toBeNull();
    expect(bodyOf((await h.text("disconnect my wallet"))[0])).toBe("No wallet is connected to this chat.");
  });

  it("'connect my wallet' in plain words works like /wallet connect", async () => {
    const h = harness({ wallet: "none" });
    const [reply] = await h.text("connect my wallet");
    expect(bodyOf(reply)).toContain("Connect your wallet");
    expect(buttons(reply)).toHaveLength(2);
  });

  it("wallets and trades are for private chats only", async () => {
    const h = harness({ chatType: "group" });
    for (const message of ["/wallet", "/portfolio", "/buy $5 of BONK", "buy $5 of BONK"]) {
      const [reply] = await h.text(message);
      expect(bodyOf(reply), message).toContain("only work in a private chat");
    }
    expect(h.calls.orders).toEqual([]);
  });

  it("without a public address the bot says wallets cannot be connected, and watching still works", async () => {
    const h = harness({ wallet: "none", noPublicUrl: true });
    expect(bodyOf((await h.text("/wallet"))[0])).toContain("isn't switched on for this bot yet");
    const watched = testWallet().address;
    expect(bodyOf((await h.text(`/wallet ${watched}`))[0])).toContain("Watching this wallet");
    const [trade] = await h.text("/buy $5 of BONK");
    expect(bodyOf(trade)).toContain("Buying and selling aren't switched on for this bot yet");
    expect(bodyOf(trade)).toContain("Nothing was bought or sold.");
  });
});

describe("/portfolio", () => {
  it("lists the holdings from CoinGecko's wallet data with values, a total and the attribution", async () => {
    const h = harness({ wallet: "watch" });
    const [reply] = await h.text("/portfolio");
    const body = bodyOf(reply);
    expect(body).toContain("💼 <b>Your portfolio</b>");
    expect(body).toContain("(watch-only)");
    expect(body).toMatch(/Total value: <b>\$[\d.]+[KMBT]?<\/b>/);
    expect(body).toMatch(/1\. <b>SOL<\/b> \(Solana\) · [\d.,]+[MB]? · \$/);
    expect(body).toContain("24h)");
    expect(body).toContain("This wallet holds 3150 different tokens. The 8 largest by value are listed.");
    expect(body).toContain('Data: Powered by <a href="https://www.coingecko.com/en/api/">CoinGecko API</a>');
    expect(body.length).toBeLessThan(4096);
  });

  it("plain words work too, and without a wallet it explains how to connect one", async () => {
    const h = harness({ wallet: "none" });
    const [reply] = await h.text("what's in my wallet");
    expect(bodyOf(reply)).toContain("To show your portfolio I need to know which wallet is yours.");
    expect(buttons(reply)).toHaveLength(2);
  });
});

describe("buy and sell: a trade card to approve in the wallet", () => {
  it("buy 500 rupees of BONK: the card shows the conversion, the quote, the costs, the verdict and approve buttons", async () => {
    const h = harness();
    const [card] = await h.text("buy 500 rupees of BONK");
    const body = bodyOf(card);
    expect(body).toContain("🧾 <b>Buy BONK</b> · waiting for your approval");
    expect(body).toMatch(/You pay: <b>0\.09\d+ SOL<\/b>/);
    // The rate is the recorded CoinGecko simple price for SOL in rupees.
    expect(body).toContain("<i>₹500 at 1 SOL = ₹5,262.79 (CoinGecko rate)</i>");
    expect(body).toContain("You receive (estimate): <b>328,976 BONK</b>");
    expect(body).toContain("At the very least: <b>327,331 BONK</b>");
    expect(body).toContain("Price impact: <b>0.57%</b>");
    expect(body).toContain("Jupiter fee: <b>0.1%</b>");
    expect(body).toContain("🟢 Risk check: <b>Looks okay</b>");
    expect(body).toContain("Contract address:\n<code>DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263</code>");
    expect(body).toContain("<b>Nothing happens until you approve in your wallet.</b>");
    expect(body).toContain("works once and expires in 10 minutes");
    expect(body).toContain('Data: Powered by <a href="https://www.coingecko.com/en/api/">CoinGecko API</a> · Swaps: <a href="https://jup.ag/">Jupiter</a>');
    expect(body.length).toBeLessThan(4096);

    const [phantom, solflare, cancel] = buttons(card);
    expect(phantom?.text).toBe("Approve in Phantom");
    expect(phantom?.url).toMatch(/^https:\/\/phantom\.com\/ul\/browse\/https%3A%2F%2Fgecko\.example%2Fw%2Fsign%3Ft%3D[\w-]+\?ref=/);
    expect(solflare?.text).toBe("Approve in Solflare");
    expect(solflare?.url).toMatch(/^https:\/\/solflare\.com\/ul\/v1\/browse\/https%3A%2F%2Fgecko\.example%2Fw%2Fsign%3Ft%3D/);
    expect(cancel?.text).toBe("Cancel");
    expect(byteLength(cancel?.callback_data ?? "")).toBeLessThanOrEqual(64);

    // The link carries only a one-time token, bound to this chat and this wallet. No transaction is in it.
    const token = tokenInLink(phantom?.url);
    const plan = h.trades!.byToken(token);
    expect(plan).toMatchObject({ chatId: 7, wallet: h.wallet.address, side: "buy", status: "pending" });
    expect(phantom?.url).not.toContain(h.unsigned.slice(0, 40));
    // Preparing a card sends nothing anywhere.
    expect(h.calls.executes).toEqual([]);
    expect(h.calls.sends).toEqual([]);
  });

  it("/buy and /sell commands are read without a model", async () => {
    const h = harness({ balances: [{ mint: MINTS.bonk, amountRaw: 500_000_000_000n, decimals: 5, frozenRaw: 0n }] });
    expect(bodyOf((await h.text("/buy $5 of BONK"))[0])).toContain("<b>Buy BONK</b>");
    const [sellCard] = await h.text("/sell half my BONK");
    expect(bodyOf(sellCard)).toContain("<b>Sell BONK</b>");
    expect(bodyOf(sellCard)).toContain("You pay: <b>2,500,000 BONK</b>");
    expect(bodyOf(sellCard)).toContain("<i>half of the 5,000,000 BONK in your wallet</i>");
    expect(bodyOf((await h.text("/buy"))[0])).toContain("/buy $5 of BONK");
    expect(bodyOf((await h.text("/sell"))[0])).toContain("/sell half my BONK");
  });

  it("a refusal says why, and that nothing was prepared", async () => {
    const h = harness();
    const [reply] = await h.text("buy $500 of BONK");
    expect(bodyOf(reply)).toBe("That trade is worth about $500, which is above this bot's limit of $50.00 per trade. Nothing was prepared. Try a smaller amount.");
    expect(buttons(reply)).toEqual([]);
    expect(bodyOf((await h.text("buy BONK"))[0])).toContain("How much do you want to buy?");
    expect(bodyOf((await h.text("sell all my BONK"))[0])).toContain("doesn't hold any BONK");
  });

  it("with no wallet, a buy gets the connect message and nothing is prepared", async () => {
    const h = harness({ wallet: "none" });
    const [reply] = await h.text("buy $5 of BONK");
    expect(bodyOf(reply)).toContain("To buy or sell, connect your wallet first. Nothing was bought or sold.");
    expect(buttons(reply).map((b) => b.text)).toEqual(["Open in Phantom", "Open in Solflare"]);
    expect(h.calls.orders).toEqual([]);
  });

  it("a HIGH RISK token: strong warning, no approve button until 'I understand the risk' is tapped", async () => {
    const h = harness();
    const [card] = await h.text("/buy $5 of RUGX");
    const body = bodyOf(card);
    expect(body).toContain("🔴 <b>HIGH RISK TOKEN.</b>");
    expect(body).toContain("<b>You could lose everything you put into this token.</b>");
    expect(body).toContain("I'll only show the approve button if you tell me you understand that.");
    expect(body).toContain(`<code>${SCAM_MINT}</code>`);
    // No link of any kind on the card: nothing to tap by accident.
    expect(buttons(card).map((b) => b.text)).toEqual(["⚠️ I understand the risk", "Cancel"]);
    expect(buttons(card).every((b) => b.url === undefined)).toBe(true);
    expect(JSON.stringify(card?.payload)).not.toContain("/w/sign");
    expect(JSON.stringify(card?.payload)).not.toContain("%2Fw%2Fsign");

    const ack = callbackOf(card, /understand/);
    expect(ack).toMatch(/^tr:ack:[\w-]+$/);
    const afterAck = await h.tap(ack, 501);
    const edit = afterAck.find((s) => s.method === "editMessageText");
    expect(edit?.payload["message_id"]).toBe(501);
    expect(bodyOf(edit)).toContain("You said you understand the risk.");
    expect(buttons(edit).map((b) => b.text)).toEqual(["Approve in Phantom", "Approve in Solflare", "Cancel"]);
    const plan = h.trades!.byToken(tokenInLink(buttons(edit)[0]?.url));
    expect(plan).toMatchObject({ riskAckRequired: true, riskAcked: true });
  });

  it("a red-token card's approval link does not work before the tap, even for someone who has it", async () => {
    const h = harness();
    await h.text("/buy $5 of RUGX");
    const plan = h.trades!.byId(7, callbackOf(h.sent.find((s) => s.method === "sendMessage"), /understand/).split(":")[2] ?? "");
    expect(plan).not.toBeNull();
    const ordersBefore = h.calls.orders.length;
    expect(await h.trades!.order(plan!.token, h.wallet.address)).toMatchObject({ ok: false, code: "risk_not_acknowledged" });
    expect(h.calls.orders).toHaveLength(ordersBefore);
  });

  it("Cancel closes the card, and a second tap or a stale card says so", async () => {
    const h = harness();
    const [card] = await h.text("buy $5 of BONK");
    const cancel = callbackOf(card, /Cancel/);
    const first = await h.tap(cancel, 501);
    expect(bodyOf(first.find((s) => s.method === "editMessageText"))).toContain("❌ Cancelled. Nothing was bought or sold.");
    expect(buttons(first.find((s) => s.method === "editMessageText"))).toEqual([]);
    const second = await h.tap(cancel, 501);
    expect(second.find((s) => s.method === "answerCallbackQuery")?.payload).toMatchObject({ show_alert: true, text: expect.stringContaining("expired or was already used") });
    expect((await h.tap("tr:x:nosuchtrade")).find((s) => s.method === "answerCallbackQuery")?.payload).toMatchObject({ show_alert: true });
  });

  it("a trade card's buttons only work in the chat the card belongs to", async () => {
    const h = harness();
    const [card] = await h.text("/buy $5 of RUGX");
    const ack = callbackOf(card, /understand/);
    const elsewhere = await h.tap(ack, 501, { id: 999, type: "private", first_name: "Eve" } as never);
    expect(elsewhere.find((s) => s.method === "answerCallbackQuery")?.payload).toMatchObject({ show_alert: true });
    expect(elsewhere.some((s) => s.method === "editMessageText")).toBe(false);
  });

  it("the Buy button under a verdict card asks how much, then makes the card", async () => {
    const h = harness();
    // The recorded CoinGecko data has BONK by its contract address.
    const [verdict] = await h.text(MINTS.bonk);
    const buy = buttons(verdict).find((b) => b.text === "Buy");
    expect(buttons(verdict).map((b) => b.text)).not.toContain("Buy (coming soon)");
    expect(buy?.callback_data).toBe(`buy:${MINTS.bonk}`);

    const asked = (await h.tap(buy!.callback_data!)).find((s) => s.method === "sendMessage");
    expect(bodyOf(asked)).toContain("How much <b>BONK</b> do you want to buy?");
    expect(bodyOf(asked)).toContain("Nothing is bought until you approve it in your wallet app.");
    expect(buttons(asked).map((b) => b.text)).toEqual(["$1", "$5", "$10"]);
    expect(h.calls.orders).toEqual([]);

    const five = buttons(asked)[1]?.callback_data ?? "";
    expect(byteLength(five)).toBeLessThanOrEqual(64);
    const card = (await h.tap(five)).find((s) => s.method === "sendMessage");
    expect(bodyOf(card)).toContain("<b>Buy BONK</b>");
    expect(bodyOf(card)).toContain("$5 at 1 SOL = $56.60 (CoinGecko rate)");
    // An amount that is not one of the buttons is ignored.
    expect((await h.tap(`ba:5000:${MINTS.bonk}`)).some((s) => s.method === "sendMessage")).toBe(false);
  });

  it("after the wallet signs, the result is posted to the chat with a Solscan link and the card is closed", async () => {
    const h = harness();
    const [card] = await h.text("buy $5 of BONK");
    const token = tokenInLink(buttons(card)[0]?.url);
    const live = await h.trades!.order(token, h.wallet.address);
    if (!live.ok) throw new Error("no order");
    h.sent.length = 0;
    const signed = toBase64(signTransaction(new Uint8Array(Buffer.from(live.transaction, "base64")), h.wallet));
    expect((await h.trades!.submit(token, signed)).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));

    const edit = h.sent.find((s) => s.method === "editMessageText");
    expect(edit?.payload["message_id"]).toBe(501);
    expect(bodyOf(edit)).toContain("Approved in your wallet and sent.");
    expect(buttons(edit)).toEqual([]);
    const result = h.sent.find((s) => s.method === "sendMessage");
    expect(bodyOf(result)).toContain("✅ <b>Buy BONK: done</b>");
    expect(bodyOf(result)).toContain("You paid 0.01 SOL and received 320,000 BONK.");
    expect(buttons(result)).toEqual([{ text: "View on Solscan", url: "https://solscan.io/tx/JupSig11111111111111111111111111111111111111" }]);
  });

  it("an order that only says 'it' goes to the agent with the chat it came from; a named token never does", async () => {
    const asked: AskOptions[] = [];
    const agent = {
      ask: async (options: AskOptions): Promise<AgentAnswer> => {
        asked.push(options);
        return { text: "A trade card is in the chat.", source: "agent", toolsUsed: [], toolCalls: 0, checked: [], guardRetries: 0, model: "m", usage: { requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, ms: 1 };
      },
    };
    const h = harness({ agent });
    await h.text("buy $5 of it");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ text: "buy $5 of it", context: { chatId: 7 } });
    await h.text("buy $5 of BONK");
    expect(asked).toHaveLength(1);
  });
});

describe("help and commands", () => {
  it("lists the wallet and trade commands", () => {
    expect(BOT_COMMANDS.map((c) => c.command)).toEqual(["check", "wallet", "portfolio", "buy", "sell", "link", "unlink", "help"]);
  });

  it("/help and /start explain wallets and that every trade needs the user's approval", async () => {
    const h = harness();
    const help = bodyOf((await h.text("/help"))[0]);
    expect(help).toContain("/wallet  connect or view your wallet");
    expect(help).toContain("<code>buy 500 rupees of WIF</code>");
    expect(help).toContain("The trade only happens if you approve it in your own wallet app. I never hold your keys.");
    expect(help).not.toContain("next phase");
    const start = bodyOf((await h.text("/start"))[0]);
    expect(start).toContain("Connect a wallet with /wallet");
    expect(start).toContain("I never hold your keys and can't move your money.");
  });

  it("without a public address /help offers the wallet but not trading", async () => {
    const h = harness({ noPublicUrl: true });
    const help = bodyOf((await h.text("/help"))[0]);
    expect(help).toContain("/wallet  connect or view your wallet");
    expect(help).not.toContain("<b>Buy and sell</b>");
  });
});

describe("links", () => {
  it("every approval and connect link is an https link to our own page", async () => {
    const h = harness();
    const [card] = await h.text("buy $5 of BONK");
    for (const button of buttons(card).filter((b) => b.url)) {
      const inner = decodeURIComponent(button.url!.split("/browse/")[1]!.split("?ref=")[0]!);
      expect(inner.startsWith(`${BASE_URL}/w/sign?t=`)).toBe(true);
      expect(new URL(button.url!).protocol).toBe("https:");
    }
  });
});
