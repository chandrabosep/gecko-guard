import { Bot, type Context } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { AgentError, type CryptoAgent } from "../agent/agent.js";
import { AGENT_CALLS_PER_HOUR, ConversationMemory, RateLimiter } from "../agent/memory.js";
import type { AccountLinker } from "../linking/index.js";
import { silentLogger, type Logger } from "../logger.js";
import { isMintAddress } from "../resolve/classify.js";
import { tokenLabel, type GeckoGuard } from "../service.js";
import { CB, parseCallbackData } from "./callbacks.js";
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
import { isSimpleTokenCheck } from "./routing.js";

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
  { command: "link", description: "Connect Alexa: /link 123456" },
  { command: "unlink", description: "Disconnect Alexa from this chat" },
  { command: "help", description: "How to use Gecko Guard" },
] as const;

/** `/start link_123456` (deep link) carries a pairing code the same way `/link 123456` does. */
const START_LINK_PREFIX = "link_";

const MAX_INPUT_LENGTH = 300;

export function createBot(options: CreateBotOptions): Bot {
  const { guard, linker } = options;
  const agent = options.agent ?? null;
  const logger = options.logger ?? silentLogger;
  const clock = options.now ?? Date.now;
  /** Last few turns per chat, so "and what about WIF?" has something to refer to. Memory only. */
  const memory = new ConversationMemory({ now: clock });
  const agentLimit = new RateLimiter({ limit: options.agentCallsPerHour ?? AGENT_CALLS_PER_HOUR, now: clock });
  const help = () => helpMessage({ questions: agent !== null });
  const bot = new Bot(options.token, options.botInfo ? { botInfo: options.botInfo } : undefined);

  const send = (ctx: Context, message: OutMessage) =>
    ctx.reply(message.text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(message.keyboard ? { reply_markup: message.keyboard } : {}),
    });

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
      const answer = await agent.ask({ text, history: memory.get(chatId), profile: "chat" });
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

  bot.command("start", (ctx) => {
    const payload = ctx.match.trim();
    if (payload.startsWith(START_LINK_PREFIX)) return runLink(ctx, payload.slice(START_LINK_PREFIX.length));
    return send(ctx, startMessage(ctx.from?.first_name));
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

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim().slice(0, MAX_INPUT_LENGTH);
    if (text.startsWith("/")) {
      await send(ctx, help());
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
      // Trades never reach the agent: it has no tool that could act on them.
      case "buy":
      case "sell":
      case "portfolio":
        await send(ctx, comingSoonMessage(intent));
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

    if (prefix === CB.buy) {
      await ctx.answerCallbackQuery({ text: BUY_COMING_SOON, show_alert: true });
      return;
    }
    // Always answer, or the button keeps showing a spinner.
    await ctx.answerCallbackQuery().catch(() => undefined);

    try {
      if (prefix === CB.check && isMintAddress(payload)) {
        await typing(ctx);
        const check = await guard.checkMint(payload);
        await send(ctx, verdictCard(check, { query: null, alternativesCount: 0, otherChainCount: 0, notes: [] }));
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
