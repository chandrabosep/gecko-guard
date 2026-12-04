import {
  getIntentName,
  getLocale,
  getRequestType,
  getUserId,
  SkillBuilders,
  type ErrorHandler,
  type RequestHandler,
  type HandlerInput,
  type Skill,
} from "ask-sdk-core";
import type { Response, SessionEndedRequest } from "ask-sdk-model";
import type { AccountLinker } from "../linking/index.js";
import { silentLogger, type Logger } from "../logger.js";
import type { GeckoGuard, LookupResult } from "../service.js";
import { settleWithin } from "./deadline.js";
import type { PhoneNotifier } from "./phone.js";
import { numberSlot, rawSlot, resolvedSlot, tokenSlot, type SpokenToken } from "./slots.js";
import { tradeReadback, voiceError, voiceNotFound, voiceVerdict, type TradeUnit, type VoiceTrade } from "./voice.js";

/**
 * The Alexa skill: a voice front-end on the same GeckoGuard service the
 * Telegram bot uses.
 *
 * Voice can look things up and can ask for a trade to be sent to the phone.
 * It can never execute one: anyone in the room can talk to a speaker.
 */

/** Alexa allows about eight seconds. We answer by this point no matter what. */
export const VOICE_DEADLINE_MS = 6_500;
/** How long a finished answer waits for Telegram to confirm delivery before saying "on its way" instead of "sent". */
export const DELIVERY_GRACE_MS = 1_200;
/** Refuse absurd amounts rather than read them back. */
const MAX_TRADE_AMOUNT = 1_000_000_000;

export const INTENTS = {
  ask: "AskTokenIntent",
  buy: "BuyIntent",
  sell: "SellIntent",
  portfolio: "PortfolioIntent",
  link: "LinkAccountIntent",
} as const;

export interface AlexaSkillDeps {
  guard: Pick<GeckoGuard, "lookup" | "explain">;
  linker: Pick<AccountLinker, "chatFor" | "issueCode" | "codeTtlMinutes">;
  phone: PhoneNotifier;
  logger?: Logger;
  /** When set, requests addressed to any other skill are rejected. */
  skillId?: string | undefined;
  /** Telegram bot username without the @, for the pairing card. */
  botUsername?: string | undefined;
  deadlineMs?: number;
  deliveryGraceMs?: number;
  now?: () => number;
}

interface SessionState {
  pendingTrade?: VoiceTrade;
}

const SAY = {
  welcome: "Welcome to Gecko Guard. Ask me about any Solana token. For example: is BONK safe?",
  welcomeUnlinked: "To get full reports on your phone, say: link my telegram.",
  whichToken: "Which token should I check? For example, say: is BONK safe?",
  whichTokenReprompt: "Tell me a token name, like BONK or Jupiter.",
  help:
    "I check how risky a Solana token looks, using data from the CoinGecko API. Ask: is BONK safe? " +
    "Say link my telegram to get full reports on your phone. " +
    "The rating is my own analysis, not financial advice. Which token should I check?",
  fallback: "Sorry, I didn't catch that. You can ask: is BONK safe? Or say help.",
  goodbye: "Goodbye.",
  anythingElse: "Anything else?",
  anythingElseReprompt: "You can ask about another token, or say stop.",
  portfolio: "Your portfolio is coming soon. For now I can check a token for you. For example: is BONK safe?",
  linkFirst: "To buy or sell by voice, link your Telegram first. Say: link my telegram.",
  linkFirstReprompt: "Say link my telegram, and I'll give you a code.",
  tooManyCodes: "You've asked for a lot of codes. Please try again in a few minutes.",
  confirmReprompt: "Say yes to send it to your phone, or no to cancel.",
  nothingToConfirm: "There's nothing waiting for a yes or no. You can ask: is BONK safe?",
  cancelled: "Okay, cancelled. Nothing was sent.",
  error: "Sorry, something went wrong on my side. Please try again.",
  reportSent: "I've sent the full report to your Telegram.",
  reportAndListSent: "I've sent the full report and the ranked list to your Telegram.",
  reportOnItsWay: "The full report is on its way to your Telegram.",
  reportFailed: "I couldn't send the report to your Telegram just now.",
  reportUnlinked: "For the full report on your phone, say: link my telegram.",
  slow: (token: string) => `Checking ${token} is taking longer than usual.`,
} as const;

/** Escapes text for SSML. Everything spoken goes through this unless it is SSML we built ourselves. */
export function ssml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function isIntent(input: HandlerInput, ...names: string[]): boolean {
  return getRequestType(input.requestEnvelope) === "IntentRequest" && names.includes(getIntentName(input.requestEnvelope));
}

/** True for "Alexa, ask Gecko Guard ...": answer and close, instead of leaving the microphone open. */
function isOneShot(input: HandlerInput): boolean {
  return input.requestEnvelope.session?.new === true && getRequestType(input.requestEnvelope) !== "LaunchRequest";
}

/** Ends a one-shot request; in an open conversation, asks what is next. */
function answer(input: HandlerInput, text: string): Response {
  if (isOneShot(input)) return input.responseBuilder.speak(ssml(text)).withShouldEndSession(true).getResponse();
  return input.responseBuilder.speak(ssml(`${text} ${SAY.anythingElse}`)).reprompt(ssml(SAY.anythingElseReprompt)).getResponse();
}

/** Asks a question and keeps the session open for the reply. */
function ask(input: HandlerInput, text: string, reprompt: string): Response {
  return input.responseBuilder.speak(ssml(text)).reprompt(ssml(reprompt)).getResponse();
}

function state(input: HandlerInput): SessionState {
  try {
    return input.attributesManager.getSessionAttributes<SessionState>();
  } catch {
    return {};
  }
}

function setState(input: HandlerInput, next: SessionState): void {
  try {
    input.attributesManager.setSessionAttributes(next);
  } catch {
    // No session on this request type: nothing to store.
  }
}

function userIdOf(input: HandlerInput): string | null {
  try {
    return getUserId(input.requestEnvelope) || null;
  } catch {
    return null;
  }
}

const CURRENCY_UNITS: Record<string, TradeUnit> = { INR: "INR", USD: "USD", USDC: "USDC", SOL: "SOL" };
const PORTIONS: Record<string, number> = { ALL: 100, HALF: 50, QUARTER: 25 };

/** For logs. Telegram errors can echo the request URL, which contains the bot token, so that is masked. */
function describeError(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.replace(/bot\d+:[\w-]+/g, "bot<redacted>");
}

export function createAlexaSkill(deps: AlexaSkillDeps): Skill {
  const { guard, linker, phone } = deps;
  const logger = deps.logger ?? silentLogger;
  const clock = deps.now ?? Date.now;
  const deadlineMs = deps.deadlineMs ?? VOICE_DEADLINE_MS;
  const graceMs = deps.deliveryGraceMs ?? DELIVERY_GRACE_MS;

  const chatFor = async (input: HandlerInput): Promise<number | null> => {
    const userId = userIdOf(input);
    if (!userId) return null;
    try {
      return await linker.chatFor(userId);
    } catch (err) {
      logger.error("alexa: link store failed", { error: describeError(err) });
      return null;
    }
  };

  /** Tries each way of writing what was heard until one finds a token. */
  const lookupSpoken = async (token: SpokenToken): Promise<LookupResult> => {
    let last: LookupResult = { kind: "empty" };
    for (const query of token.queries) {
      last = await guard.lookup(query);
      if (last.kind === "assessed") return last;
    }
    return last;
  };

  /**
   * Sends the full report to Telegram. Never rejects: resolves true when the
   * verdict card was delivered.
   */
  const deliverReport = async (chatId: number, found: Extract<LookupResult, { kind: "assessed" }>): Promise<boolean> => {
    try {
      const check = await guard.explain(found.assessed);
      await phone.sendReport(chatId, {
        check,
        query: found.query,
        ranked: found.ranked,
        otherChainCount: found.otherChainCount,
        notes: found.notes,
      });
      return true;
    } catch (err) {
      logger.error("alexa: could not send report to Telegram", { error: describeError(err) });
      return false;
    }
  };

  /** The lookup outlived the voice deadline: finish it and put the outcome on the phone. */
  const finishOnPhone = (work: Promise<LookupResult>, chatId: number, token: SpokenToken): void => {
    void work
      .then(async (found) => {
        if (found.kind === "assessed") await deliverReport(chatId, found);
        else if (found.kind === "not_found") await phone.sendNotFound(chatId, found.query, found.otherChainCount);
        else await phone.sendNotFound(chatId, token.spoken, 0);
      })
      .catch(async (err: unknown) => {
        logger.warn("alexa: late lookup failed", { error: describeError(err) });
        await phone.sendProblem(chatId, token.display, err).catch(() => undefined);
      });
  };

  // ---------------------------------------------------------------- handlers

  const Launch: RequestHandler = {
    canHandle: (input) => getRequestType(input.requestEnvelope) === "LaunchRequest",
    handle: async (input) => {
      const linked = (await chatFor(input)) !== null;
      const text = linked ? SAY.welcome : `${SAY.welcome} ${SAY.welcomeUnlinked}`;
      return ask(input, text, SAY.whichTokenReprompt);
    },
  };

  const AskToken: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.ask),
    handle: async (input) => {
      const deadline = clock() + deadlineMs;
      const token = tokenSlot(input);
      if (!token) return ask(input, SAY.whichToken, SAY.whichTokenReprompt);

      const chatId = await chatFor(input);
      const work = lookupSpoken(token);
      const looked = await settleWithin(work, deadline - clock());

      if (looked.status === "timeout") {
        logger.warn("alexa: lookup passed the voice deadline", { deadlineMs, linked: chatId !== null });
        if (chatId !== null) {
          finishOnPhone(work, chatId, token);
          return answer(input, `${SAY.slow(token.spoken)} I'll send the full report to your Telegram as soon as it's ready.`);
        }
        work.catch(() => undefined);
        return answer(input, `${SAY.slow(token.spoken)} Please ask me again in a moment.`);
      }
      if (looked.status === "error") {
        logger.warn("alexa: lookup failed", { error: describeError(looked.error) });
        return answer(input, voiceError(looked.error));
      }

      const found = looked.value;
      if (found.kind === "empty") return ask(input, SAY.whichToken, SAY.whichTokenReprompt);
      if (found.kind === "not_found") return answer(input, voiceNotFound(token.spoken));

      const shared = found.query !== null && found.ranked.length > 1;
      const verdict = voiceVerdict({ assessed: found.assessed, query: found.query, sameNameCount: found.ranked.length });
      if (chatId === null) return answer(input, `${verdict} ${SAY.reportUnlinked}`);

      // The card goes out in the background (it may wait for Claude). Say "sent" only if it really was.
      const delivery = await settleWithin(deliverReport(chatId, found), Math.min(graceMs, deadline - clock()));
      const tail =
        delivery.status === "timeout"
          ? SAY.reportOnItsWay
          : delivery.status === "done" && delivery.value
            ? shared
              ? SAY.reportAndListSent
              : SAY.reportSent
            : SAY.reportFailed;
      return answer(input, `${verdict} ${tail}`);
    },
  };

  /** Reads the trade slots. Returns the trade, or the question to ask when something is missing. */
  const readTrade = (input: HandlerInput, side: "buy" | "sell"): { trade: VoiceTrade } | { question: string } => {
    const token = tokenSlot(input);
    const example = side === "buy" ? "buy 500 rupees of BONK" : "sell 500 rupees of BONK";
    if (!token) return { question: `Which token do you want to ${side}? Say, for example: ${example}.` };

    const base = { side, tokenSpoken: token.spoken, tokenDisplay: token.display, tokenQuery: token.queries[0] ?? token.spoken };
    const portion = side === "sell" ? resolvedSlot(input, "portion") : undefined;
    const amount = numberSlot(input, "amount");
    const percent = portion ? PORTIONS[portion.id.toUpperCase()] : undefined;
    if (amount === undefined && percent !== undefined) return { trade: { ...base, amount: percent, unit: "PERCENT" } };

    const how = side === "buy" ? `buy 500 rupees of ${token.spoken}` : `sell 500 rupees of ${token.spoken}, or sell all my ${token.spoken}`;
    if (amount === undefined) return { question: `How much ${token.spoken} do you want to ${side}? Say, for example: ${how}.` };
    if (amount > MAX_TRADE_AMOUNT) return { question: `That amount is too large for me. Say, for example: ${how}.` };

    const currency = resolvedSlot(input, "currency");
    const saidCurrency = rawSlot(input, "currency");
    if (saidCurrency && !currency) {
      return { question: `I can take amounts in rupees, dollars, U S D C or SOL. Say, for example: ${how}.` };
    }
    const unit = currency ? CURRENCY_UNITS[currency.id.toUpperCase()] : "TOKEN";
    if (!unit) return { question: `I can take amounts in rupees, dollars, U S D C or SOL. Say, for example: ${how}.` };
    return { trade: { ...base, amount, unit } };
  };

  const Trade: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.buy, INTENTS.sell),
    handle: async (input) => {
      const side = getIntentName(input.requestEnvelope) === INTENTS.sell ? "sell" : "buy";
      if ((await chatFor(input)) === null) return ask(input, SAY.linkFirst, SAY.linkFirstReprompt);

      const read = readTrade(input, side);
      if ("question" in read) return ask(input, read.question, read.question);

      // Voice only proposes. The order waits here for a yes, and even then it only goes to the phone.
      setState(input, { ...state(input), pendingTrade: read.trade });
      return ask(input, tradeReadback(read.trade), SAY.confirmReprompt);
    },
  };

  const Yes: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.YesIntent"),
    handle: async (input) => {
      const deadline = clock() + deadlineMs;
      const { pendingTrade: trade, ...rest } = state(input);
      if (!trade) return ask(input, SAY.nothingToConfirm, SAY.whichTokenReprompt);
      setState(input, rest);

      const chatId = await chatFor(input);
      if (chatId === null) return ask(input, SAY.linkFirst, SAY.linkFirstReprompt);

      const done = trade.side === "buy" ? "bought" : "sold";
      const sent = await settleWithin(phone.sendTradeProposal(chatId, trade), deadline - clock());
      if (sent.status === "error") {
        logger.error("alexa: could not send trade request to Telegram", { error: describeError(sent.error) });
        return answer(input, `I couldn't reach your Telegram just now, so nothing was sent and nothing was ${done}. Please try again.`);
      }
      if (sent.status === "timeout") {
        return answer(input, `Your request is on its way to your Telegram. Nothing is ${done} until you approve it on your phone.`);
      }
      return answer(
        input,
        `I've sent it to your Telegram. Approving with your wallet arrives in the next update, so nothing has been ${done}.`,
      );
    },
  };

  const No: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.NoIntent"),
    handle: (input) => {
      const { pendingTrade, ...rest } = state(input);
      setState(input, rest);
      if (pendingTrade) return answer(input, SAY.cancelled);
      return input.responseBuilder.speak(ssml(SAY.goodbye)).withShouldEndSession(true).getResponse();
    },
  };

  const Portfolio: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.portfolio),
    handle: (input) => answer(input, SAY.portfolio),
  };

  const LinkAccount: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.link),
    handle: async (input) => {
      const userId = userIdOf(input);
      if (!userId) return answer(input, SAY.error);
      const alreadyLinked = (await chatFor(input)) !== null;

      const issued = linker.issueCode(userId);
      if (!issued.ok) return answer(input, SAY.tooManyCodes);

      const digits = `<say-as interpret-as="digits">${issued.code}</say-as>`;
      const minutes = linker.codeTtlMinutes;
      const intro = alreadyLinked ? "Your Telegram is already linked. To move it to another chat, here is a new code. " : "";
      const speech =
        ssml(`${intro}Open the Gecko Guard bot in Telegram and send: slash link, then the code `) +
        `${digits}. <break time="400ms"/>` +
        ssml("Again, the code is ") +
        `${digits}. ` +
        ssml(`It works once, for ${minutes} minutes.`);
      const bot = deps.botUsername ? `@${deps.botUsername}` : "the Gecko Guard bot";
      return input.responseBuilder
        .speak(speech)
        .withSimpleCard("Gecko Guard pairing code", `Send this message to ${bot} in Telegram:\n/link ${issued.code}\n\nThe code works once and expires in ${minutes} minutes.`)
        .withShouldEndSession(true)
        .getResponse();
    },
  };

  const Help: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.HelpIntent"),
    handle: (input) => ask(input, SAY.help, SAY.whichTokenReprompt),
  };

  const Stop: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.CancelIntent", "AMAZON.StopIntent", "AMAZON.NavigateHomeIntent"),
    handle: (input) => {
      setState(input, {});
      return input.responseBuilder.speak(ssml(SAY.goodbye)).withShouldEndSession(true).getResponse();
    },
  };

  const Fallback: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.FallbackIntent"),
    handle: (input) => ask(input, SAY.fallback, SAY.whichTokenReprompt),
  };

  const SessionEnded: RequestHandler = {
    canHandle: (input) => getRequestType(input.requestEnvelope) === "SessionEndedRequest",
    handle: (input) => {
      const request = input.requestEnvelope.request as SessionEndedRequest;
      if (request.reason === "ERROR") logger.warn("alexa: session ended with an error", { type: request.error?.type, message: request.error?.message });
      // A SessionEndedRequest cannot be answered with speech.
      return input.responseBuilder.getResponse();
    },
  };

  /** Any intent the model has that no handler above claimed. */
  const Unhandled: RequestHandler = {
    canHandle: () => true,
    handle: (input) =>
      getRequestType(input.requestEnvelope) === "IntentRequest"
        ? ask(input, SAY.fallback, SAY.whichTokenReprompt)
        : input.responseBuilder.getResponse(),
  };

  const Errors: ErrorHandler = {
    canHandle: () => true,
    handle: (input, error) => {
      logger.error("alexa: handler failed", { error: describeError(error) });
      return input.responseBuilder.speak(ssml(SAY.error)).withShouldEndSession(true).getResponse();
    },
  };

  const builder = SkillBuilders.custom()
    .addRequestHandlers(Launch, AskToken, Trade, Yes, No, Portfolio, LinkAccount, Help, Stop, Fallback, SessionEnded, Unhandled)
    .addRequestInterceptors((input) => {
      const type = getRequestType(input.requestEnvelope);
      logger.debug("alexa request", {
        type,
        intent: type === "IntentRequest" ? getIntentName(input.requestEnvelope) : undefined,
        locale: getLocale(input.requestEnvelope),
        newSession: input.requestEnvelope.session?.new,
      });
    })
    .addErrorHandlers(Errors)
    .withCustomUserAgent("gecko-guard");
  if (deps.skillId) builder.withSkillId(deps.skillId);
  return builder.create();
}
