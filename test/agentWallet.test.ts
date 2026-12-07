import { describe, expect, it, vi } from "vitest";
import { CryptoAgent } from "../src/agent/agent.js";
import { SYSTEM_PROMPT } from "../src/agent/prompt.js";
import { amountWasStated, createAgentTools, isExplicitOrder, TOOL_DEFINITIONS, TOOL_NAMES, WALLET_TOOLS, type AgentWalletAccess, type ToolContext } from "../src/agent/tools.js";
import type { Llm } from "../src/llm/client.js";
import type { TradeRequest } from "../src/trade/types.js";
import { buttonsOf, TEST_CHAT, tradingStack, type TradingStackOptions } from "./helpers/trading.js";

/**
 * The agent's two wallet tools. `wallet_portfolio` reads. `prepare_trade` puts
 * a trade card in the chat, and only when the user's own message is an order
 * that states the amount. Neither can execute anything: the only things the
 * tools can reach are "read the portfolio" and "propose a card".
 */

const notUsed = () => {
  throw new Error("not used in this test");
};
const baseDeps = {
  guard: { lookup: notUsed, resolve: notUsed },
  client: { getTrendingPools: notUsed, getTokenOhlcv: notUsed, getPoolOhlcv: notUsed, getToken: notUsed, getCoinsMarkets: notUsed, supportsTokenOhlcv: true },
} as never as Parameters<typeof createAgentTools>[0];

function fakeWallet(outcome: Awaited<ReturnType<AgentWalletAccess["propose"]>> = "card") {
  const proposals: Array<{ chatId: number; request: TradeRequest; origin: string }> = [];
  const portfolios: number[] = [];
  const wallet: AgentWalletAccess = {
    portfolioData: async (chatId) => {
      portfolios.push(chatId);
      return null;
    },
    propose: async (chatId, request, origin) => {
      proposals.push({ chatId, request, origin });
      return outcome;
    },
  };
  return { wallet, proposals, portfolios };
}

const order = { side: "buy", token: "BONK", amount: 5, unit: "USD", pay_with: "SOL" };
const said = (userText: string, chatId: number | undefined = TEST_CHAT): ToolContext => ({ chatId, userText });

describe("prepare_trade", () => {
  it("prepares a card for an explicit order, tells the model nothing was executed, and gives it no numbers to repeat", async () => {
    const { wallet, proposals } = fakeWallet();
    const tools = createAgentTools({ ...baseDeps, wallet });
    const outcome = await tools.run(TOOL_NAMES.prepareTrade, order, said("buy $5 of it"));
    expect(outcome.isError).toBe(false);
    expect(proposals).toEqual([{ chatId: TEST_CHAT, origin: "agent", request: { side: "buy", token: "BONK", amount: 5, unit: "USD", counter: "SOL" } }]);
    const result = JSON.parse(outcome.content) as { status: string; executed: boolean; note: string };
    expect(result.status).toBe("trade_card_sent");
    expect(result.executed).toBe(false);
    expect(result.note).toContain("NOTHING has been bought or sold");
    expect(result.note).toContain("approves it in their own wallet app");
    expect(outcome.content).not.toMatch(/\d/);
    expect(outcome.checked).toEqual([]);
  });

  it("never executes: with the real trade desk behind it, the tool ends at a card waiting for the wallet", async () => {
    const stack = tradingStack();
    await stack.ready;
    stack.desk.attach(stack.api);
    const tools = createAgentTools({ ...baseDeps, wallet: stack.desk });
    const outcome = await tools.run(TOOL_NAMES.prepareTrade, order, said("buy $5 of BONK please"));
    expect(JSON.parse(outcome.content)).toMatchObject({ status: "trade_card_sent", executed: false });

    // What exists now: one card in the chat, one pending plan. Nothing signed, nothing sent, nothing executed.
    expect(stack.sent).toHaveLength(1);
    expect(buttonsOf(stack.sent[0]).map((b) => b.text)).toEqual(["Approve in Phantom", "Approve in Solflare", "Cancel"]);
    expect(stack.calls.executes).toEqual([]);
    expect(stack.calls.sends).toEqual([]);
    expect(stack.calls.orders).toHaveLength(1); // the quote on the card
    // Running every tool the agent has, in any order, cannot get past this point: no tool takes a signature.
    for (const tool of TOOL_DEFINITIONS) expect(JSON.stringify(tool.input_schema)).not.toMatch(/signature|signed|private|secret|seed/i);
  });

  it("the wallet access the tools are given has exactly two abilities: read the portfolio, propose a card", () => {
    const { wallet } = fakeWallet();
    expect(Object.keys(wallet).sort()).toEqual(["portfolioData", "propose"]);
    // The third wallet tool, the trade history, is read-only like the portfolio: it needs the wallet's address and nothing else.
    expect([...WALLET_TOOLS].sort()).toEqual(["prepare_trade", "wallet_portfolio", "wallet_recent_activity"]);
    const prepare = TOOL_DEFINITIONS.find((t) => t.name === TOOL_NAMES.prepareTrade)!;
    expect(prepare.description).toContain("It executes nothing and cannot");
    expect(prepare.description).toContain("Never call it for a question");
    expect(SYSTEM_PROMPT).toContain("You cannot trade or move money, and you never say you did.");
    expect(SYSTEM_PROMPT).toContain("never on your own initiative");
  });

  it("refuses when the user's message is not an order, whatever the model asks for", async () => {
    const { wallet, proposals } = fakeWallet();
    const tools = createAgentTools({ ...baseDeps, wallet });
    for (const text of [
      "should I buy $5 of BONK?",
      "is BONK a good buy at $5",
      "what happens if I buy $5 of bonk",
      "how do I buy $5 of bonk",
      "tell me about bonk, 5 dollars is my budget",
      "what's trending today",
      "",
    ]) {
      const outcome = await tools.run(TOOL_NAMES.prepareTrade, order, said(text));
      expect(outcome.isError, text).toBe(true);
      expect(outcome.content, text).toContain("Not prepared");
    }
    // A sell order does not authorise a buy.
    expect((await tools.run(TOOL_NAMES.prepareTrade, order, said("sell 5 dollars of it"))).isError).toBe(true);
    expect(proposals).toEqual([]);
  });

  it("refuses an amount the user did not state in this message", async () => {
    const { wallet, proposals } = fakeWallet();
    const tools = createAgentTools({ ...baseDeps, wallet });
    // The model picks, changes or carries over an amount.
    expect((await tools.run(TOOL_NAMES.prepareTrade, order, said("buy some bonk"))).content).toContain("amount must be stated by the user");
    expect((await tools.run(TOOL_NAMES.prepareTrade, { ...order, amount: 50 }, said("buy $5 of bonk"))).isError).toBe(true);
    expect((await tools.run(TOOL_NAMES.prepareTrade, { ...order, side: "sell", amount: 100, unit: "PERCENT" }, said("sell half of it"))).isError).toBe(true);
    expect((await tools.run(TOOL_NAMES.prepareTrade, order, said("yes, buy it"))).isError).toBe(true);
    expect(proposals).toEqual([]);

    // Stated amounts pass, including the words for a share.
    expect((await tools.run(TOOL_NAMES.prepareTrade, { ...order, side: "sell", amount: 50, unit: "PERCENT" }, said("sell half of it"))).isError).toBe(false);
    expect((await tools.run(TOOL_NAMES.prepareTrade, { ...order, side: "sell", amount: 100, unit: "PERCENT" }, said("ok sell all of that"))).isError).toBe(false);
    expect((await tools.run(TOOL_NAMES.prepareTrade, { ...order, amount: 1000, unit: "EUR" }, said("buy 1,000 euros of it"))).isError).toBe(false);
    expect(proposals).toHaveLength(3);
  });

  it("needs to know which chat is asking, and trading to be set up", async () => {
    const { wallet, proposals } = fakeWallet();
    const tools = createAgentTools({ ...baseDeps, wallet });
    // The voice path gives no chat: trades by voice have their own intent and a spoken yes.
    const noChat = await tools.run(TOOL_NAMES.prepareTrade, order, { userText: "buy $5 of bonk" });
    expect(noChat.isError).toBe(true);
    expect(noChat.content).toContain("private Telegram chat");
    expect((await tools.run(TOOL_NAMES.prepareTrade, order)).isError).toBe(true);
    expect(proposals).toEqual([]);
    const off = await createAgentTools(baseDeps).run(TOOL_NAMES.prepareTrade, order, said("buy $5 of bonk"));
    expect(off.content).toContain("not set up");
  });

  it("passes on what the desk did, without inventing a reason", async () => {
    for (const [outcome, status, phrase] of [
      ["needs_wallet", "wallet_needed", "connect their wallet"],
      ["refused", "not_prepared", "Do not guess the reason"],
      ["unavailable", "not_prepared", "not switched on"],
    ] as const) {
      const { wallet } = fakeWallet(outcome);
      const result = await createAgentTools({ ...baseDeps, wallet }).run(TOOL_NAMES.prepareTrade, order, said("buy $5 of bonk"));
      expect(JSON.parse(result.content)).toMatchObject({ status, executed: false });
      expect(result.content).toContain(phrase);
    }
  });

  it("is never answered from the cache: each order is its own card", async () => {
    const { wallet, proposals } = fakeWallet();
    const tools = createAgentTools({ ...baseDeps, wallet });
    await tools.run(TOOL_NAMES.prepareTrade, order, said("buy $5 of bonk"));
    await tools.run(TOOL_NAMES.prepareTrade, order, said("buy $5 of bonk"));
    await tools.run(TOOL_NAMES.prepareTrade, order, said("buy $5 of bonk", 8));
    expect(proposals.map((p) => p.chatId)).toEqual([TEST_CHAT, TEST_CHAT, 8]);
  });

  it("rejects malformed input before anything happens", async () => {
    const { wallet, proposals } = fakeWallet();
    const tools = createAgentTools({ ...baseDeps, wallet });
    for (const bad of [{ ...order, amount: -5 }, { ...order, amount: 0 }, { ...order, unit: "DOGE" }, { ...order, side: "short" }, { side: "buy" }, { ...order, token: "" }]) {
      expect((await tools.run(TOOL_NAMES.prepareTrade, bad, said("buy $5 of bonk"))).isError).toBe(true);
    }
    expect(proposals).toEqual([]);
  });

  it("the order and amount checks read the user's words", () => {
    expect(isExplicitOrder("buy $5 of BONK", "buy")).toBe(true);
    expect(isExplicitOrder("please buy 5 dollars of it", "buy")).toBe(true);
    expect(isExplicitOrder("ok, sell half", "sell")).toBe(true);
    expect(isExplicitOrder("swap 10 usdc into bonk", "buy")).toBe(true);
    expect(isExplicitOrder("buy $5 of BONK", "sell")).toBe(false);
    expect(isExplicitOrder("Should I buy it?", "buy")).toBe(false);
    expect(isExplicitOrder("can I sell it later", "sell")).toBe(false);
    expect(isExplicitOrder("bonk", "buy")).toBe(false);
    expect(isExplicitOrder("can you buy $5 of that?", "buy")).toBe(true);
    expect(isExplicitOrder("I'd like to sell half of it", "sell")).toBe(true);
    expect(isExplicitOrder("yes please, go ahead and buy 5 dollars of it", "buy")).toBe(true);
    expect(isExplicitOrder("is it a good buy at $5", "buy")).toBe(false);
    expect(isExplicitOrder("people who buy this lose money", "buy")).toBe(false);
    expect(isExplicitOrder("I never said buy $5 of it", "buy")).toBe(false);
    expect(amountWasStated("buy 0.05 sol of it", 0.05, "SOL")).toBe(true);
    expect(amountWasStated("buy 5 of it", 50, "USD")).toBe(false);
    expect(amountWasStated("sell everything", 100, "PERCENT")).toBe(true);
    expect(amountWasStated("sell a quarter of it", 25, "PERCENT")).toBe(true);
    expect(amountWasStated("sell half", 50, "USD")).toBe(false);
  });
});

describe("wallet_portfolio", () => {
  async function tools(options: TradingStackOptions = {}) {
    const stack = tradingStack(options);
    await stack.ready;
    stack.desk.attach(stack.api);
    return { stack, tools: createAgentTools({ ...baseDeps, wallet: stack.desk }) };
  }

  it("returns the holdings as formatted figures the answer can quote, and sends nothing", async () => {
    const { stack, tools: t } = await tools();
    const outcome = await t.run(TOOL_NAMES.portfolio, {}, said("what's in my wallet"));
    expect(outcome.isError).toBe(false);
    const result = JSON.parse(outcome.content) as { connected: boolean; wallet_mode: string; total_value: string; holdings: Array<Record<string, string>>; note: string };
    expect(result.connected).toBe(true);
    expect(result.wallet_mode).toBe("connected and verified");
    expect(result.total_value).toMatch(/^\$[\d.]+[KMBT]?$/);
    expect(result.holdings[0]).toMatchObject({ token: "Solana (SOL)", contract_address: "native SOL" });
    expect(result.holdings[0]?.["value"]).toMatch(/^\$/);
    expect(result.note).toContain("Coingecko");
    expect(stack.sent).toEqual([]);
  });

  it("says so when no wallet is connected, and refuses without a chat", async () => {
    const { tools: t } = await tools({ wallet: "none" });
    expect(JSON.parse((await t.run(TOOL_NAMES.portfolio, {}, said("my bags?"))).content)).toMatchObject({ connected: false });
    expect((await t.run(TOOL_NAMES.portfolio, {}, {})).isError).toBe(true);
    expect((await createAgentTools(baseDeps).run(TOOL_NAMES.portfolio, {}, said("x"))).content).toContain("not set up");
  });

  it("one chat's portfolio is never served to another from the cache", async () => {
    const { wallet, portfolios } = fakeWallet();
    const t = createAgentTools({ ...baseDeps, wallet });
    await t.run(TOOL_NAMES.portfolio, {}, said("my wallet", 7));
    await t.run(TOOL_NAMES.portfolio, {}, said("my wallet", 8));
    await t.run(TOOL_NAMES.portfolio, {}, said("my wallet", 7));
    expect(portfolios).toEqual([7, 8, 7]);
  });
});

describe("the agent loop and the wallet tools", () => {
  const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  function scriptedLlm(replies: Array<Record<string, unknown>>) {
    let i = 0;
    const create = vi.fn(async () => replies[i++] ?? { stop_reason: "end_turn", content: [{ type: "text", text: "Done." }], usage: USAGE });
    return { client: { beta: { messages: { create } } }, agentModel: "claude-opus-5-5", agentVoiceModel: "claude-haiku-5-5" } as unknown as Llm;
  }
  const toolCall = (name: string, input: unknown) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name, input }], usage: USAGE });
  const says = (text: string) => ({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: USAGE });

  it("hands each tool the chat that asked and the user's own words, which the model cannot change", async () => {
    const seen: Array<{ name: string; context: ToolContext | undefined }> = [];
    const agent = new CryptoAgent({
      llm: scriptedLlm([toolCall(TOOL_NAMES.prepareTrade, order), says("A trade card is in the chat. Nothing is bought unless you approve it in your wallet.")]),
      tools: {
        definitions: TOOL_DEFINITIONS,
        run: async (name, _input, context) => {
          seen.push({ name, context });
          return { content: JSON.stringify({ status: "trade_card_sent", executed: false }), isError: false, checked: [] };
        },
      },
    });
    const answer = await agent.ask({ text: "  buy $5 of it  ", context: { chatId: 42 } });
    expect(seen).toEqual([{ name: "prepare_trade", context: { chatId: 42, userText: "buy $5 of it" } }]);
    expect(answer.source).toBe("agent");
    expect(answer.text).toContain("Nothing is bought unless you approve it");
  });

  it("a model that tries to trade on its own initiative gets an error back, and no card appears", async () => {
    const stack = tradingStack();
    await stack.ready;
    stack.desk.attach(stack.api);
    const agent = new CryptoAgent({
      // The user asked a question. The model calls the trade tool anyway.
      llm: scriptedLlm([toolCall(TOOL_NAMES.prepareTrade, order), says("I can't prepare a trade from a question. Send it as an order if you want one.")]),
      tools: createAgentTools({ ...baseDeps, wallet: stack.desk }),
    });
    const answer = await agent.ask({ text: "is bonk worth 5 dollars?", context: { chatId: TEST_CHAT } });
    expect(stack.sent).toEqual([]);
    expect(stack.calls.orders).toEqual([]);
    expect(stack.calls.executes).toEqual([]);
    expect(answer.toolsUsed).toEqual([]);
  });

  it("without a chat (the voice path) the wallet tools do nothing", async () => {
    const stack = tradingStack();
    await stack.ready;
    stack.desk.attach(stack.api);
    const agent = new CryptoAgent({
      llm: scriptedLlm([toolCall(TOOL_NAMES.prepareTrade, order), says("Say: buy 5 dollars of bonk, and I will read it back.")]),
      tools: createAgentTools({ ...baseDeps, wallet: stack.desk }),
    });
    await agent.ask({ text: "buy 5 dollars of bonk", profile: "voice" });
    expect(stack.sent).toEqual([]);
    expect(stack.calls.orders).toEqual([]);
  });
});
