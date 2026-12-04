import { Bot, type Context } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { silentLogger, type Logger } from "../logger.js";
import { isMintAddress } from "../resolve/classify.js";
import type { GeckoGuard } from "../service.js";
import { CB, parseCallbackData } from "./callbacks.js";
import {
  alternativesMessage,
  askForTokenMessage,
  BUY_COMING_SOON,
  comingSoonMessage,
  detailsMessages,
  errorMessage,
  helpMessage,
  notFoundMessage,
  startMessage,
  unknownIntentMessage,
  verdictCard,
  type OutMessage,
} from "./messages.js";

export interface CreateBotOptions {
  token: string;
  guard: GeckoGuard;
  logger?: Logger;
  /** Skips the getMe call (tests). */
  botInfo?: BotFullInfo;
}

export const BOT_COMMANDS = [
  { command: "check", description: "Check a Solana token: /check BONK" },
  { command: "help", description: "How to use Gecko Guard" },
] as const;

const MAX_INPUT_LENGTH = 300;

export function createBot(options: CreateBotOptions): Bot {
  const { guard } = options;
  const logger = options.logger ?? silentLogger;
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

  /** Name, ticker or address -> verdict card. */
  const runCheck = async (ctx: Context, input: string) => {
    const text = input.trim().slice(0, MAX_INPUT_LENGTH);
    if (text === "") {
      await send(ctx, askForTokenMessage());
      return;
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
      }
    } catch (err) {
      await sendError(ctx, err, "check");
    }
  };

  bot.command("start", (ctx) => send(ctx, startMessage(ctx.from?.first_name)));
  bot.command("help", (ctx) => send(ctx, helpMessage()));
  bot.command("check", (ctx) => runCheck(ctx, ctx.match));

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim().slice(0, MAX_INPUT_LENGTH);
    if (text.startsWith("/")) {
      await send(ctx, helpMessage());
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
        await runCheck(ctx, intent.token ?? "");
        return;
      case "help":
        await send(ctx, helpMessage());
        return;
      case "compare":
      case "buy":
      case "sell":
      case "portfolio":
        await send(ctx, comingSoonMessage(intent));
        return;
      default:
        await send(ctx, unknownIntentMessage());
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
