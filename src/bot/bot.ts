import { Bot, type Context } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { AgentError, type CryptoAgent } from "../agent/agent.js";
import { AGENT_CALLS_PER_HOUR, ConversationMemory, RateLimiter } from "../agent/memory.js";
import type { AccountLinker } from "../linking/index.js";
import { parseIntentRegex } from "../llm/intentRegex.js";
import { silentLogger, type Logger } from "../logger.js";
import { isMintAddress } from "../resolve/classify.js";
import { tokenLabel, type GeckoGuard } from "../service.js";
import { isPronounToken, tradeRequestFromIntent } from "../trade/request.js";
import type { TradeRequest } from "../trade/types.js";
import { chatLabel } from "../wallet/connect.js";
import { CB, parseCallbackData, TRADE_ACTION, WALLET_ACTION } from "./callbacks.js";
import type { TradeDesk } from "./desk.js";
import {
  agentBusyMessage,
  agentErrorMessage,
  agentReplyMessage,
  alternativesMessage,
  askForTokenMessage,
  BUY_COMING_SOON,
  comingSoonMessage,
  detailsMessages,
  errorMessage,
  helpMessage,
  linkedMessage,
  linkFailedMessage,
  linkPrivateOnlyMessage,
  linkUnavailableMessage,
  linkUsageMessage,
  notFoundMessage,
  startMessage,
  unknownIntentMessage,
  unlinkedMessage,
  verdictCard,
  type OutMessage,
} from "./messages.js";
import { sendOptions } from "./banner.js";
import { isSimpleTokenCheck } from "./routing.js";
import { buyAmountMessage, QUICK_BUY_USD, tradeGoneMessage, tradeUsageMessage, walletPrivateOnlyMessage } from "./walletMessages.js";

export interface CreateBotOptions {
  token: string;
  guard: GeckoGuard;
  logger?: Logger;
  /** Alexa pairing. Without it, /link and /unlink say the feature is off. */
  linker?: Pick<AccountLinker, "redeemCode" | "unlinkChat" | "codeTtlMinutes">;
  /**
   * The question-answering agent. Without it (no Anthropic key) free text that
   * is not a token check gets the "I can check tokens" hint, as before.
   */
  agent?: Pick<CryptoAgent, "ask"> | null;
  /**
   * Wallets, portfolio and trades. Without it, buy, sell and portfolio messages
   * get the "not available" reply and the cards have no working Buy button.
   */
  desk?: TradeDesk | null;
  /** Public address the banner pictures are served from (src/bot/banner.ts). Without it messages carry no picture. */
  bannerBaseUrl?: string | undefined;
  /** Agent answers allowed per chat per hour. */
  agentCallsPerHour?: number;
  /** Clock for the agent's rate limit and conversation memory (tests). */
  now?: () => number;
  /** Skips the getMe call (tests). */
  botInfo?: BotFullInfo;
}

/** Telegram shows "typing…" for about five seconds per call. */
const TYPING_REFRESH_MS = 4_500;

export const BOT_COMMANDS = [
  { command: "check", description: "Check a Solana token: /check BONK" },
  { command: "wallet", description: "Connect or view your wallet" },
  { command: "portfolio", description: "What your wallet holds" },
  { command: "buy", description: "Buy a token: /buy $5 of BONK" },
  { command: "sell", description: "Sell a token: /sell half my BONK" },
  { command: "link", description: "Connect Alexa: /link 123456" },
  { command: "unlink", description: "Disconnect Alexa from this chat" },
  { command: "help", description: "How to use Gecko Guard" },
] as const;

/** `/start link_123456` (deep link) carries a pairing code the same way `/link 123456` does. */
const START_LINK_PREFIX = "link_";

const MAX_INPUT_LENGTH = 300;

/** "connect my wallet", "link my phantom wallet", "change wallet". */
const WALLET_CONNECT_RE = /^(?:please\s+)?(?:connect|link|add|set\s?up|change|switch)\s+(?:to\s+)?(?:my|a|the|another)?\s*(?:new\s+)?(?:phantom\s+|solflare\s+|solana\s+)?wallet\b/i;
const WALLET_DISCONNECT_RE = /^(?:please\s+)?(?:disconnect|unlink|remove|forget)\s+(?:my\s+|the\s+)?wallet\b/i;

export function createBot(options: CreateBotOptions): Bot {
  const { guard, linker } = options;
  const agent = options.agent ?? null;
  const desk = options.desk ?? null;
  const logger = options.logger ?? silentLogger;
  const clock = options.now ?? Date.now;
  /** Last few turns per chat, so "and what about WIF?" has something to refer to. Memory only. */
  const memory = new ConversationMemory({ now: clock });
  const agentLimit = new RateLimiter({ limit: options.agentCallsPerHour ?? AGENT_CALLS_PER_HOUR, now: clock });
  const trading = desk?.tradingEnabled === true;
  const help = () => helpMessage({ questions: agent !== null, wallet: desk !== null, trading });
  const bot = new Bot(options.token, options.botInfo ? { botInfo: options.botInfo } : undefined);
  desk?.attach(bot.api);
  const cardOptions = { trading };

  const send = (ctx: Context, message: OutMessage) =>
    ctx.reply(message.text, sendOptions(message, options.bannerBaseUrl));

  const sendError = async (ctx: Context, err: unknown, where: string) => {
    logger.error(`${where} failed`, { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
    await ctx.reply(errorMessage(err)).catch(() => undefined);
  };

  const typing = (ctx: Context) => ctx.replyWithChatAction("typing").catch(() => undefined);

  /** Keeps the typing indicator alive during a slow answer. Returns the function that stops it. */
  const keepTyping = (ctx: Context): (() => void) => {
    void typing(ctx);
    const timer = setInterval(() => void typing(ctx), TYPING_REFRESH_MS);
    return () => clearInterval(timer);
  };

  /** Name, ticker or address -> verdict card. Resolves with the token's label when a card was sent. */
  const runCheck = async (ctx: Context, input: string): Promise<string | null> => {
    const text = input.trim().slice(0, MAX_INPUT_LENGTH);
    if (text === "") {
      await send(ctx, askForTokenMessage());
      return null;
    }
    await typing(ctx);
    try {
      const result = await guard.check(text);
      if (result.kind === "empty") await send(ctx, askForTokenMessage());
      else if (result.kind === "not_found") await send(ctx, notFoundMessage(result.query, result.otherChainCount));
      else {
        await send(
          ctx,
          verdictCard(result.check, {
            query: result.query,
            alternativesCount: result.alternatives.length,
            otherChainCount: result.otherChainCount,
            notes: result.notes,
            ...cardOptions,
          }),
        );
        return tokenLabel(result.check.facts);
      }
    } catch (err) {
      await sendError(ctx, err, "check");
    }
    return null;
  };

  /**
   * Free text -> the agent. It decides which CoinGecko tools to call; it has
   * none that trades. Limited per chat, because every answer spends API credits.
   */
  const runAgent = async (ctx: Context, text: string) => {
    if (!agent || !ctx.chat) return;
    const chatId = ctx.chat.id;
    const allowed = agentLimit.take(chatId);
    if (!allowed.ok) {
      await send(ctx, agentBusyMessage(allowed.retryAfterMs));
      return;
    }
    const stopTyping = keepTyping(ctx);
    try {
      // Wallet tools only ever act on the chat they were asked in, and only in a private chat.
      const context = desk && ctx.chat.type === "private" ? { chatId } : undefined;
      const answer = await agent.ask({ text, history: memory.get(chatId), profile: "chat", ...(context ? { context } : {}) });
      memory.add(chatId, { user: text, assistant: answer.text });
      logger.debug("agent answer", { source: answer.source, tools: answer.toolsUsed, toolCalls: answer.toolCalls, ms: answer.ms, guardRetries: answer.guardRetries });
      await send(ctx, agentReplyMessage(answer));
    } catch (err) {
      logger.error("agent failed", { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
      await send(ctx, agentErrorMessage(err instanceof AgentError ? err.kind : "api")).catch(() => undefined);
    } finally {
      stopTyping();
    }
  };

  /** A verdict card for free text, remembered so a follow-up question knows which token "it" is. */
  const runCheckFromChat = async (ctx: Context, text: string, token: string) => {
    const label = await runCheck(ctx, token);
    if (label && agent && ctx.chat) memory.add(ctx.chat.id, { user: text, assistant: `(Gecko Guard sent its verdict card for ${label}.)` });
  };

  /** `/link 123456`: ties the Alexa account that was given this code to this chat. */
  const runLink = async (ctx: Context, input: string) => {
    if (!linker) {
      await send(ctx, linkUnavailableMessage());
      return;
    }
    if (ctx.chat?.type !== "private") {
      await send(ctx, linkPrivateOnlyMessage());
      return;
    }
    if (input.trim() === "") {
      await send(ctx, linkUsageMessage(linker.codeTtlMinutes));
      return;
    }
    try {
      // Spaces and dashes are tolerated; anything that is not six digits counts as a wrong guess.
      const outcome = await linker.redeemCode(input, ctx.chat.id);
      await send(ctx, outcome.ok ? linkedMessage() : linkFailedMessage(outcome.reason));
      if (outcome.ok) logger.info("alexa linked to a Telegram chat");
    } catch (err) {
      await sendError(ctx, err, "link");
    }
  };

  /**
   * Anything about a wallet happens in a private chat: a wallet belongs to one
   * person, and a trade card in a group would hand its approval link to everyone.
   * Resolves with the chat id when it is fine to go on.
   */
  const privateChat = async (ctx: Context): Promise<number | null> => {
    if (ctx.chat?.type === "private") return ctx.chat.id;
    await send(ctx, walletPrivateOnlyMessage());
    return null;
  };

  /** Runs a desk action with the typing indicator on. The desk sends its own messages. */
  const withDesk = async (ctx: Context, where: string, action: (desk: TradeDesk, chatId: number) => Promise<unknown>): Promise<void> => {
    if (!desk) return;
    const chatId = await privateChat(ctx);
    if (chatId === null) return;
    const stopTyping = keepTyping(ctx);
    try {
      await action(desk, chatId);
    } catch (err) {
      await sendError(ctx, err, where);
    } finally {
      stopTyping();
    }
  };

  /** `/wallet`, `/wallet <address>`, `/wallet disconnect`. */
  const runWallet = (ctx: Context, input: string) => {
    const arg = input.trim();
    if (/^(disconnect|remove|unlink|forget)$/i.test(arg)) return withDesk(ctx, "wallet", (d, chatId) => d.disconnect(chatId));
    if (/^(connect|change|new)$/i.test(arg)) return withDesk(ctx, "wallet", (d, chatId) => d.sendConnect(chatId));
    if (arg !== "") return withDesk(ctx, "wallet", (d, chatId) => d.watch(chatId, arg));
    return withDesk(ctx, "wallet", (d, chatId) => d.showWallet(chatId));
  };

  const runPortfolio = (ctx: Context) => withDesk(ctx, "portfolio", (d, chatId) => d.showPortfolio(chatId));

  /**
   * A buy or sell order: the desk prepares it and puts a trade card in the
   * chat. That is all the bot can do. The trade itself needs the user's own
   * approval in their wallet app.
   */
  const runTrade = (ctx: Context, request: TradeRequest) => withDesk(ctx, "trade", (d, chatId) => d.propose(chatId, request, "telegram"));

  /** `/buy $5 of BONK`, `/sell half my WIF`: read with the fixed parser, never a model. */
  const runTradeCommand = async (ctx: Context, side: "buy" | "sell", input: string) => {
    if (!desk) {
      await send(ctx, comingSoonMessage({ type: side, source: "regex" }));
      return;
    }
    const words = input.trim().slice(0, MAX_INPUT_LENGTH);
    if (words === "") {
      await send(ctx, tradeUsageMessage(side));
      return;
    }
    const request = tradeRequestFromIntent({ ...parseIntentRegex(`${side} ${words}`), type: side }, words);
    if (request) await runTrade(ctx, request);
  };

  if (desk) {
    // What to call this chat's owner in the message their wallet signs.
    bot.use((ctx, next) => {
      if (ctx.chat?.type === "private") desk.noteChat(ctx.chat.id, chatLabel(ctx.from?.first_name, ctx.from?.username));
      return next();
    });
  }

  bot.command("start", (ctx) => {
    const payload = ctx.match.trim();
    if (payload.startsWith(START_LINK_PREFIX)) return runLink(ctx, payload.slice(START_LINK_PREFIX.length));
    return send(ctx, startMessage(ctx.from?.first_name, { wallet: desk !== null }));
  });
  bot.command("help", (ctx) => send(ctx, help()));
  bot.command("link", (ctx) => runLink(ctx, ctx.match));
  bot.command("unlink", async (ctx) => {
    if (!linker) {
      await send(ctx, linkUnavailableMessage());
      return;
    }
    try {
      await send(ctx, unlinkedMessage(await linker.unlinkChat(ctx.chat.id)));
    } catch (err) {
      await sendError(ctx, err, "unlink");
    }
  });
  bot.command("check", (ctx) => runCheck(ctx, ctx.match));
  bot.command("wallet", (ctx) => (desk ? runWallet(ctx, ctx.match) : send(ctx, comingSoonMessage({ type: "portfolio", source: "regex" }))));
  bot.command("portfolio", (ctx) => (desk ? runPortfolio(ctx) : send(ctx, comingSoonMessage({ type: "portfolio", source: "regex" }))));
  bot.command("buy", (ctx) => runTradeCommand(ctx, "buy", ctx.match));
  bot.command("sell", (ctx) => runTradeCommand(ctx, "sell", ctx.match));

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim().slice(0, MAX_INPUT_LENGTH);
    if (text.startsWith("/")) {
      await send(ctx, help());
      return;
    }
    if (desk && WALLET_DISCONNECT_RE.test(text)) {
      await runWallet(ctx, "disconnect");
      return;
    }
    if (desk && WALLET_CONNECT_RE.test(text)) {
      await runWallet(ctx, "connect");
      return;
    }
    await typing(ctx);
    let intent;
    try {
      intent = await guard.parseIntent(text);
    } catch (err) {
      await sendError(ctx, err, "intent");
      return;
    }
    logger.debug("intent", { type: intent.type, source: intent.source });

    switch (intent.type) {
      case "explain":
        // "is BONK safe?" keeps the verdict card. Anything the card does not answer goes to the agent.
        if (!agent || isSimpleTokenCheck(text, intent.token)) await runCheckFromChat(ctx, text, intent.token ?? "");
        else await runAgent(ctx, text);
        return;
      case "help":
        await send(ctx, help());
        return;
      // An order with its token named never reaches the agent: it is read by code and goes straight to a trade card.
      case "buy":
      case "sell": {
        const request = desk ? tradeRequestFromIntent(intent, text) : null;
        if (!desk || !request) await send(ctx, comingSoonMessage(intent));
        // "buy $5 of it": only the conversation knows which token. The agent may prepare the card; it cannot do more.
        else if (agent && isPronounToken(intent.token) && ctx.chat.type === "private") await runAgent(ctx, text);
        else await runTrade(ctx, request);
        return;
      }
      case "portfolio":
        if (desk) await runPortfolio(ctx);
        else await send(ctx, comingSoonMessage(intent));
        return;
      case "compare":
        if (agent) await runAgent(ctx, text);
        else await send(ctx, comingSoonMessage(intent));
        return;
      default:
        if (agent) await runAgent(ctx, text);
        else await send(ctx, unknownIntentMessage());
    }
  });

  bot.on("callback_query:data", async (ctx) => {
    const parsed = parseCallbackData(ctx.callbackQuery.data);
    if (!parsed) {
      await ctx.answerCallbackQuery();
      return;
    }
    const { prefix, payload } = parsed;

    if (prefix === CB.buy && !trading) {
      await ctx.answerCallbackQuery({ text: BUY_COMING_SOON, show_alert: true });
      return;
    }
    if (prefix === CB.trade && desk) {
      // The buttons of a trade card. They only ever change the card: approving happens in the wallet app.
      const [action, tradeId] = payload.split(":");
      const messageId = ctx.callbackQuery.message?.message_id;
      const chatId = ctx.chat?.id;
      let live = false;
      try {
        if (chatId !== undefined && tradeId) {
          if (action === TRADE_ACTION.acknowledgeRisk) live = await desk.acknowledgeRisk(chatId, tradeId, messageId);
          else if (action === TRADE_ACTION.cancel) live = await desk.cancel(chatId, tradeId, messageId);
        }
      } catch (err) {
        logger.error("trade button failed", { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
      }
      await ctx.answerCallbackQuery(live ? undefined : { text: tradeGoneMessage(), show_alert: true }).catch(() => undefined);
      return;
    }
    // Always answer, or the button keeps showing a spinner.
    await ctx.answerCallbackQuery().catch(() => undefined);

    try {
      if (prefix === CB.check && isMintAddress(payload)) {
        await typing(ctx);
        const check = await guard.checkMint(payload);
        await send(ctx, verdictCard(check, { query: null, alternativesCount: 0, otherChainCount: 0, notes: [], ...cardOptions }));
      } else if (prefix === CB.more && isMintAddress(payload)) {
        await typing(ctx);
        const assessed = await guard.assess(payload);
        for (const text of detailsMessages(assessed)) await send(ctx, { text });
      } else if (prefix === CB.alternatives) {
        await typing(ctx);
        const resolution = await guard.resolve(payload);
        if (resolution.kind === "candidates") {
          await send(ctx, alternativesMessage(resolution.query, [resolution.top, ...resolution.alternatives], resolution.otherChainCount));
        } else if (resolution.kind === "not_found") {
          await send(ctx, notFoundMessage(resolution.query, resolution.otherChainCount));
        } else {
          await send(ctx, askForTokenMessage());
        }
      } else if (prefix === CB.query) {
        await runCheck(ctx, payload);
      } else if (prefix === CB.buy && isMintAddress(payload) && desk) {
        // "Buy" under a verdict card: ask how much. Nothing is prepared yet.
        if ((await privateChat(ctx)) === null) return;
        await typing(ctx);
        const { facts } = await guard.assess(payload);
        await send(ctx, buyAmountMessage(facts.symbol ?? facts.name ?? "this token", facts.mint));
      } else if (prefix === CB.buyAmount && desk) {
        const [usdText, mint] = payload.split(":");
        const usd = Number(usdText);
        if (mint && isMintAddress(mint) && (QUICK_BUY_USD as readonly number[]).includes(usd)) {
          await runTrade(ctx, { side: "buy", token: mint, amount: usd, unit: "USD" });
        }
      } else if (prefix === CB.wallet && desk) {
        if (payload === WALLET_ACTION.portfolio) await runPortfolio(ctx);
        else if (payload === WALLET_ACTION.connect) await runWallet(ctx, "connect");
        else if (payload === WALLET_ACTION.disconnect) await runWallet(ctx, "disconnect");
      }
    } catch (err) {
      await sendError(ctx, err, `callback ${prefix}`);
    }
  });

  bot.catch((err) => {
    logger.error("unhandled bot error", { error: err.error instanceof Error ? `${err.error.name}: ${err.error.message}` : String(err.error) });
  });

  return bot;
}
