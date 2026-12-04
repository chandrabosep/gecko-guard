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
import { AgentError, type CryptoAgent } from "../agent/agent.js";
import { AGENT_CALLS_PER_HOUR, RateLimiter, type AgentTurn } from "../agent/memory.js";
import type { AccountLinker } from "../linking/index.js";
import { silentLogger, type Logger } from "../logger.js";
import type { GeckoGuard, LookupResult } from "../service.js";
import { settleWithin } from "./deadline.js";
import type { PhoneNotifier } from "./phone.js";
import { buildQuestion, QUERY_SLOT, QUESTION_INTENT, QUESTION_INTENT_NAMES, routeQuestion, slotLooksLikeQuestion, toSpeech } from "./questions.js";
import { numberSlot, rawSlot, resolvedSlot, tokenFromSpeech, tokenSlot, type SpokenToken, type TokenLookups } from "./slots.js";
import type { TrendingEntities } from "./trending.js";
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
/**
 * How long the last token someone asked about stays "the report" they mean in a
 * later request, and how long a report they could not get yet waits for them to link.
 */
export const RECENT_TOKEN_MS = 10 * 60_000;
/**
 * Time kept back from the voice deadline for the agent: its last model request
 * is given this much less than what is left, so the answer can still be spoken.
 */
export const AGENT_VOICE_MARGIN_MS = 350;
/** Question-and-answer pairs carried in the session, so a follow-up ("and WIF?") has context. */
const MAX_VOICE_TURNS = 3;
const MAX_VOICE_TURN_CHARS = 300;
/** Refuse absurd amounts rather than read them back. */
const MAX_TRADE_AMOUNT = 1_000_000_000;
/** The remembered-token map is bounded: beyond this many accounts the oldest entry goes. */
const MAX_RECENT_USERS = 500;

export const INTENTS = {
  ask: "AskTokenIntent",
  buy: "BuyIntent",
  sell: "SellIntent",
  portfolio: "PortfolioIntent",
  link: "LinkAccountIntent",
  repeatCode: "RepeatCodeIntent",
  sendReport: "SendReportIntent",
  /** The meaning-free catch-all carriers. The other question intents are in QUESTION_CARRIERS. */
  question: QUESTION_INTENT,
} as const;

export interface AlexaSkillDeps {
  guard: Pick<GeckoGuard, "lookup" | "explain">;
  /**
   * Answers free-form questions. Without it (no Anthropic key) the skill keeps
   * to token checks and says so when asked something else.
   */
  agent?: Pick<CryptoAgent, "ask"> | null;
  /** Agent answers allowed per Alexa account per hour. */
  agentCallsPerHour?: number;
  /** `onLinked`, when present, lets a report asked for before linking go out the moment the link is made. */
  linker: Pick<AccountLinker, "chatFor" | "issueCode" | "liveCode" | "codeTtlMinutes"> & Partial<Pick<AccountLinker, "onLinked">>;
  phone: PhoneNotifier;
  /**
   * The ticker of a CoinGecko coin id. The TOKEN values in the interaction model
   * carry coin ids (pnpm alexa:sync-tokens), and a match is looked up by its ticker.
   */
  tickerOf?: TokenLookups["tickerOf"];
  /**
   * Today's trending tokens. When present, the first response of each session
   * carries them to Alexa as dynamic entities for the TOKEN slot, so a token
   * that started trending after the model was built is still recognised.
   */
  trending?: Pick<TrendingEntities, "directive" | "token"> | null;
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
  /** The last token talked about, so "send the report to my telegram" knows which one. */
  lastToken?: SpokenToken;
  /** What was said last, as SSML without the <speak> wrapper, so "repeat" can say it again. */
  lastSpeech?: string;
  lastReprompt?: string;
  /** The last thing said was a pairing code. "Repeat" then reads the code that is valid now, not a recording. */
  lastWasCode?: boolean;
  /** The last few questions and spoken answers, for follow-ups. */
  turns?: AgentTurn[];
}

/** What `converse` keeps for "repeat": the response, the response marked as a pairing code, or nothing. */
type Memo = "remember" | "code" | "skip";

const SAY = {
  welcome: "Welcome to Gecko Guard. Ask me about any Solana token, or anything about crypto. For example: is BONK safe?",
  welcomeUnlinked: "To get full reports on your phone, say: link my telegram.",
  whichToken: "Which token should I check? For example, say: is BONK safe?",
  whichTokenReprompt: "Tell me a token name, like BONK or Jupiter.",
  help:
    "I check how risky a Solana token looks, and answer questions about crypto, using data from the CoinGecko API. " +
    "Just ask in your own words, like: is BONK safe? Or: what's trending on Solana? " +
    "Say link my telegram to get full reports on your phone. " +
    "The rating is my own analysis, not financial advice. Which token should I check?",
  fallback: "Sorry, I didn't catch that. Just ask in your own words, like: is BONK safe, or what's trending on Solana. You can also say: send the report to my telegram.",
  fallbackReprompt: "Ask me anything about crypto, like: is BONK safe. Or say stop.",
  whatQuestion: "What would you like to know? For example: what's trending on Solana?",
  whatQuestionReprompt: "Ask me about a token, or anything about crypto.",
  questionsOff: "I can only check tokens right now. Ask me, for example: is BONK safe?",
  questionsBusy: "You've asked a lot of questions this hour, so I need a short break. I can still check a token: is BONK safe?",
  questionSlowLinked: "That one needs a bit more digging than I have time for here. I'll send the full answer to your Telegram.",
  questionSlowUnlinked: "That one is taking longer than I have time for here. Ask me again in a moment, or say link my telegram to get full answers on your phone.",
  questionFailed: "Sorry, I couldn't answer that just now. Please try again, or ask me about a token.",
  tradeHow: (side: "buy" | "sell") =>
    `I never trade by myself. To send a ${side} request to your phone, say it as an order with an amount, like: ${side} 500 rupees of BONK.`,
  tradeHowReprompt: "Say, for example: buy 500 rupees of BONK. Or ask me about a token.",
  nothingToRepeat: "There's nothing to repeat yet. You can ask: is BONK safe?",
  goodbye: "Goodbye.",
  anythingElse: "Anything else?",
  anythingElseReprompt: "You can ask about another token, or say stop.",
  portfolio: "Your portfolio is coming soon. For now I can check a token for you. For example: is BONK safe?",
  linkFirst: "To buy or sell by voice, link your Telegram first. Say: link my telegram.",
  linkFirstReprompt: "Say link my telegram, and I'll give you a code.",
  tooManyCodes: "You've asked for a lot of codes. Please try again in a few minutes.",
  codeReprompt: "To hear the code again, say: what's the code. Or ask me about a token.",
  codeNotNeeded: "Your Telegram is already linked, so you don't need a code.",
  codeExpired: "That code has run out. Here is a new one. ",
  confirmReprompt: "Say yes to send it to your phone, or no to cancel.",
  nothingToConfirm: "There's nothing waiting for a yes or no. You can ask: is BONK safe?",
  cancelled: "Okay, cancelled. Nothing was sent.",
  error: "Sorry, something went wrong on my side. Please try again.",
  reportSent: "I've sent the full report to your Telegram.",
  reportAndListSent: "I've sent the full report and the ranked list to your Telegram.",
  reportOnItsWay: "The full report is on its way to your Telegram.",
  reportFailed: "I couldn't send the report to your Telegram just now.",
  reportUnlinked: "For the full report on your phone, say: link my telegram.",
  sendUnlinked: "Your Telegram isn't linked yet. Say: link my telegram, and I'll give you a code.",
  sendUnlinkedToken: (token: string) =>
    `Your Telegram isn't linked yet. Say: link my telegram, and I'll give you a code. If you link in the next ${RECENT_TOKEN_MS / 60_000} minutes, the ${token} report arrives on its own.`,
  whichReport: "Which token's report should I send? Say, for example: send the BONK report to my telegram.",
  tokenReportSent: (token: string) => `I've sent the full ${token} report to your Telegram.`,
  tokenReportAndListSent: (token: string) => `I've sent the full ${token} report and the ranked list to your Telegram.`,
  tokenReportOnItsWay: (token: string) => `The full ${token} report is on its way to your Telegram.`,
  slow: (token: string) => `Checking ${token} is taking longer than usual.`,
  slowButComing: "I'll send the full report to your Telegram as soon as it's ready.",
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

/**
 * Speaks SSML and keeps the session open for a reply. A session Alexa has closed
 * sends the next thing the user says to Alexa itself, not to this skill, so
 * every response that expects more goes through here and carries a reprompt.
 */
function converse(input: HandlerInput, speech: string, reprompt: string, memo: Memo = "remember"): Response {
  if (memo !== "skip") {
    const { lastWasCode: _previous, ...rest } = state(input);
    setState(input, { ...rest, lastSpeech: speech, lastReprompt: reprompt, ...(memo === "code" ? { lastWasCode: true } : {}) });
  }
  return input.responseBuilder.speak(speech).reprompt(reprompt).getResponse();
}

/** Ends a one-shot request; in an open conversation, asks what is next. */
function answer(input: HandlerInput, text: string): Response {
  if (isOneShot(input)) return input.responseBuilder.speak(ssml(text)).withShouldEndSession(true).getResponse();
  return converse(input, ssml(`${text} ${SAY.anythingElse}`), ssml(SAY.anythingElseReprompt));
}

/** Asks a question and keeps the session open for the reply. */
function ask(input: HandlerInput, text: string, reprompt: string, memo: Memo = "remember"): Response {
  return converse(input, ssml(text), ssml(reprompt), memo);
}

/** A token read back from session attributes. They arrive in the request, so the shape is checked before use. */
function isSpokenToken(value: unknown): value is SpokenToken {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const queries = v["queries"];
  return (
    typeof v["spoken"] === "string" &&
    typeof v["display"] === "string" &&
    Array.isArray(queries) &&
    queries.length > 0 &&
    queries.length <= 5 &&
    queries.every((q) => typeof q === "string" && q !== "" && q.length <= 64)
  );
}

/** Question-and-answer pairs read back from session attributes. They arrive in the request, so they are checked and trimmed. */
function voiceTurns(value: unknown): AgentTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: AgentTurn[] = [];
  for (const item of value.slice(-MAX_VOICE_TURNS)) {
    if (typeof item !== "object" || item === null) continue;
    const { user, assistant } = item as Record<string, unknown>;
    if (typeof user !== "string" || typeof assistant !== "string" || user === "" || assistant === "") continue;
    turns.push({ user: user.slice(0, MAX_VOICE_TURN_CHARS), assistant: assistant.slice(0, MAX_VOICE_TURN_CHARS) });
  }
  return turns;
}

/** A whole "send the grass report to my telegram" sentence that Alexa put in the {token} slot. */
const SEND_REPORT_RE = /\bsend\b.*\b(report|telegram|phone)\b/;
const REPORT_FILLERS = new Set(["me", "the", "a", "my", "full", "whole", "that", "this", "it"]);

/** The token named in such a sentence ("send the grass report ..." -> grass), if one was. */
function reportTokenFromSpeech(heard: string): SpokenToken | null {
  const before = /\bsend (.*?)\breport\b/.exec(heard.toLowerCase())?.[1] ?? "";
  const words = before.split(/\s+/).filter((word) => word !== "" && !REPORT_FILLERS.has(word));
  return words.length > 0 ? tokenFromSpeech(words.join(" ")) : null;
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
  const agent = deps.agent ?? null;
  const logger = deps.logger ?? silentLogger;
  const clock = deps.now ?? Date.now;
  const agentLimit = new RateLimiter({ limit: deps.agentCallsPerHour ?? AGENT_CALLS_PER_HOUR, now: clock });
  const deadlineMs = deps.deadlineMs ?? VOICE_DEADLINE_MS;
  const graceMs = deps.deliveryGraceMs ?? DELIVERY_GRACE_MS;
  const trending = deps.trending ?? null;
  const lookups: TokenLookups = { tickerOf: deps.tickerOf, trendingToken: trending ? (mint) => trending.token(mint) : undefined };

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

  /**
   * The last token each account asked about. A one-shot request closes its
   * session, so "Alexa, ask Gecko Guard to send the report to my telegram" a
   * minute later has no session to look in. Memory only, and short-lived.
   */
  const recent = new Map<string, { token: SpokenToken; at: number; awaitingLink: boolean }>();

  /** Remembers the token for this session and this account. `awaitingLink`: the user wants its report but is not linked yet. */
  const noteToken = (input: HandlerInput, token: SpokenToken, awaitingLink = false): void => {
    setState(input, { ...state(input), lastToken: token });
    const userId = userIdOf(input);
    if (!userId) return;
    const now = clock();
    for (const [key, entry] of recent) if (now - entry.at > RECENT_TOKEN_MS) recent.delete(key);
    recent.delete(userId);
    if (recent.size >= MAX_RECENT_USERS) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
    recent.set(userId, { token, at: now, awaitingLink });
  };

  const lastToken = (input: HandlerInput): SpokenToken | null => {
    const inSession = state(input).lastToken;
    if (isSpokenToken(inSession)) return inSession;
    const userId = userIdOf(input);
    const entry = userId ? recent.get(userId) : undefined;
    return entry && clock() - entry.at <= RECENT_TOKEN_MS ? entry.token : null;
  };

  // A report the user could not get because they were not linked goes out as soon as they link.
  // It only ever goes to the chat that just redeemed this account's own code, once, within the window.
  linker.onLinked?.(async ({ alexaUserId, chatId }) => {
    const entry = recent.get(alexaUserId);
    if (!entry?.awaitingLink || clock() - entry.at > RECENT_TOKEN_MS) return;
    entry.awaitingLink = false;
    try {
      const found = await lookupSpoken(entry.token);
      if (found.kind === "assessed") await deliverReport(chatId, found);
    } catch (err) {
      logger.warn("alexa: could not send the waiting report after linking", { error: describeError(err) });
    }
  });

  /** Sends the full report for a token (the one named, else the last one talked about) to the linked chat. */
  const sendReport = async (input: HandlerInput, named: SpokenToken | null): Promise<Response> => {
    const deadline = clock() + deadlineMs;
    const token = named ?? lastToken(input);
    const chatId = await chatFor(input);
    if (chatId === null) {
      if (token) noteToken(input, token, true);
      return ask(input, token ? SAY.sendUnlinkedToken(token.spoken) : SAY.sendUnlinked, SAY.linkFirstReprompt);
    }
    if (!token) return ask(input, SAY.whichReport, SAY.whichTokenReprompt);
    noteToken(input, token);

    const work = lookupSpoken(token);
    const looked = await settleWithin(work, deadline - clock());
    if (looked.status === "timeout") {
      logger.warn("alexa: report lookup passed the voice deadline", { deadlineMs });
      finishOnPhone(work, chatId, token);
      return answer(input, `${SAY.slow(token.spoken)} ${SAY.slowButComing}`);
    }
    if (looked.status === "error") {
      logger.warn("alexa: report lookup failed", { error: describeError(looked.error) });
      return answer(input, voiceError(looked.error));
    }
    const found = looked.value;
    if (found.kind !== "assessed") return answer(input, voiceNotFound(token.spoken));

    const shared = found.query !== null && found.ranked.length > 1;
    const delivery = await settleWithin(deliverReport(chatId, found), Math.min(graceMs, deadline - clock()));
    if (delivery.status === "timeout") return answer(input, SAY.tokenReportOnItsWay(token.spoken));
    if (delivery.status === "error" || !delivery.value) return answer(input, SAY.reportFailed);
    return answer(input, shared ? SAY.tokenReportAndListSent(token.spoken) : SAY.tokenReportSent(token.spoken));
  };

  /**
   * Reads a pairing code out and keeps listening, so "what's the code" or
   * "repeat" straight afterwards reaches the skill. `minutesLeft` is set when
   * the code is one the user was already given.
   */
  const speakCode = (input: HandlerInput, code: string, intro: string, minutesLeft?: number): Response => {
    const digits = `<say-as interpret-as="digits">${code}</say-as>`;
    const total = linker.codeTtlMinutes;
    const speech =
      minutesLeft === undefined
        ? ssml(`${intro}Open the Gecko Guard bot in Telegram and send: slash link, then the code `) +
          `${digits}. <break time="400ms"/>` +
          ssml("Again, the code is ") +
          `${digits}. ` +
          ssml(`It works once, for ${total} minutes.`)
        : ssml(`${intro}The code is `) +
          `${digits}. <break time="400ms"/>` +
          ssml("Again, ") +
          `${digits}. ` +
          ssml(`Send slash link, then that code, to the Gecko Guard bot in Telegram. It works for about ${minutesLeft} more ${minutesLeft === 1 ? "minute" : "minutes"}.`);
    const bot = deps.botUsername ? `@${deps.botUsername}` : "the Gecko Guard bot";
    const expires = minutesLeft === undefined ? `in ${total} minutes` : `in about ${minutesLeft} ${minutesLeft === 1 ? "minute" : "minutes"}`;
    input.responseBuilder.withSimpleCard("Gecko Guard pairing code", `Send this message to ${bot} in Telegram:\n/link ${code}\n\nThe code works once and expires ${expires}.`);
    return converse(input, speech, ssml(SAY.codeReprompt), "code");
  };

  /** A brand new code. Any earlier code for the account stops working. */
  const issueCode = (input: HandlerInput, userId: string, intro: string): Response => {
    const issued = linker.issueCode(userId);
    if (!issued.ok) return answer(input, SAY.tooManyCodes);
    return speakCode(input, issued.code, intro);
  };

  /** "What's the code?": the code the user already has while it is still valid, and a new one only when it is not. */
  const repeatCode = async (input: HandlerInput): Promise<Response> => {
    const userId = userIdOf(input);
    if (!userId) return answer(input, SAY.error);
    const live = linker.liveCode(userId);
    if (live) return speakCode(input, live.code, "", Math.max(1, Math.ceil((live.expiresAt - clock()) / 60_000)));
    // No live code: it was used (so the account is linked), it ran out, or none was ever asked for.
    if ((await chatFor(input)) !== null) return answer(input, SAY.codeNotNeeded);
    return issueCode(input, userId, state(input).lastWasCode ? SAY.codeExpired : "");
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

  /** The deterministic verdict for one token, spoken, with the full card sent to a linked phone. */
  const checkToken = async (input: HandlerInput, token: SpokenToken, deadline: number, question?: string): Promise<Response> => {
    const chatId = await chatFor(input);
    const work = lookupSpoken(token);
    const looked = await settleWithin(work, deadline - clock());

    if (looked.status === "timeout") {
      logger.warn("alexa: lookup passed the voice deadline", { deadlineMs, linked: chatId !== null });
      noteToken(input, token);
      if (chatId !== null) {
        finishOnPhone(work, chatId, token);
        return answer(input, `${SAY.slow(token.spoken)} ${SAY.slowButComing}`);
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
    if (found.kind === "not_found") {
      // It read like "is X safe" but X is no token ("how risky is the bonk ecosystem"): let the agent take the question.
      if (question !== undefined && agent) return askAgent(input, question, deadline);
      return answer(input, voiceNotFound(token.spoken));
    }

    const shared = found.query !== null && found.ranked.length > 1;
    const verdict = voiceVerdict({ assessed: found.assessed, query: found.query, sameNameCount: found.ranked.length });
    // Unlinked: the report waits a few minutes, and goes out by itself if the user links in that time.
    noteToken(input, token, chatId === null);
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
  };

  /** A question that outlived the voice deadline: answer it in full, in writing, on the phone. */
  const answerOnPhone = (chatId: number, question: string, history: AgentTurn[]): void => {
    if (!agent) return;
    void agent
      .ask({ text: question, history, profile: "chat" })
      .then((reply) => phone.sendAnswer(chatId, question, reply))
      .catch(async (err: unknown) => {
        logger.warn("alexa: late answer failed", { error: describeError(err) });
        await phone.sendAnswer(chatId, question, null).catch(() => undefined);
      });
  };

  /**
   * A free-form question -> the agent, which decides what to fetch from the
   * CoinGecko API. It has to answer inside the voice deadline. If it cannot,
   * the request is cancelled, Alexa says so, and a linked user gets the full
   * answer in Telegram.
   */
  const askAgent = async (input: HandlerInput, question: string, deadline: number): Promise<Response> => {
    if (!agent) return ask(input, SAY.questionsOff, SAY.whichTokenReprompt);
    const userId = userIdOf(input);
    if (userId && !agentLimit.take(userId).ok) return ask(input, SAY.questionsBusy, SAY.whichTokenReprompt);

    const chatId = await chatFor(input);
    const history = voiceTurns(state(input).turns);
    const controller = new AbortController();
    const budget = deadline - clock() - AGENT_VOICE_MARGIN_MS;
    const work = agent.ask({ text: question, history, profile: "voice", timeoutMs: budget, signal: controller.signal });
    const settled = await settleWithin(work, deadline - clock());

    if (settled.status === "done") {
      const spoken = toSpeech(settled.value.text);
      if (spoken !== "") {
        const [checked] = settled.value.checked;
        if (checked) {
          const { name, symbol } = checked.assessed.facts;
          const said = tokenFromSpeech(checked.query ?? symbol ?? name ?? "");
          if (said) noteToken(input, said);
        }
        setState(input, { ...state(input), turns: [...history, { user: question, assistant: spoken }].slice(-MAX_VOICE_TURNS) });
        logger.debug("alexa: agent answer", { source: settled.value.source, tools: settled.value.toolsUsed, ms: settled.value.ms });
        return converse(input, ssml(`${spoken} ${SAY.anythingElse}`), ssml(SAY.anythingElseReprompt));
      }
    }

    const timedOut = settled.status === "timeout" || (settled.status === "error" && settled.error instanceof AgentError && settled.error.kind === "timeout");
    if (!timedOut) {
      logger.warn("alexa: agent failed", { error: settled.status === "error" ? describeError(settled.error) : "empty answer" });
      return ask(input, SAY.questionFailed, SAY.whichTokenReprompt);
    }
    // Stop the voice-sized attempt. The tool data it fetched stays cached for the next one.
    controller.abort();
    work.catch(() => undefined);
    logger.warn("alexa: question passed the voice deadline", { deadlineMs, linked: chatId !== null });
    if (chatId === null) return ask(input, SAY.questionSlowUnlinked, SAY.whatQuestionReprompt);
    answerOnPhone(chatId, question, history);
    return ask(input, SAY.questionSlowLinked, SAY.anythingElseReprompt);
  };

  const AskToken: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.ask),
    handle: async (input) => {
      const deadline = clock() + deadlineMs;
      // With a bare {token} sample in the model, Alexa sometimes files a whole sentence under the slot.
      const heard = rawSlot(input, "token");
      const unmatched = heard !== undefined && !resolvedSlot(input, "token");
      if (heard && unmatched && SEND_REPORT_RE.test(heard.toLowerCase())) {
        return sendReport(input, reportTokenFromSpeech(heard));
      }
      // A whole question in the slot ("trending on solana today") is the agent's to answer, not a token to look up.
      if (heard && unmatched && agent && slotLooksLikeQuestion(heard)) return askAgent(input, heard, deadline);
      const token = tokenSlot(input, lookups);
      if (!token) return ask(input, SAY.whichToken, SAY.whichTokenReprompt);
      return checkToken(input, token, deadline);
    },
  };

  /** Reads the trade slots. Returns the trade, or the question to ask when something is missing. */
  const readTrade = (input: HandlerInput, side: "buy" | "sell"): { trade: VoiceTrade } | { question: string } => {
    const token = tokenSlot(input, lookups);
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

  const SendReport: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.sendReport),
    handle: (input) => sendReport(input, tokenSlot(input, lookups)),
  };

  const linkAccount = async (input: HandlerInput): Promise<Response> => {
    const userId = userIdOf(input);
    if (!userId) return answer(input, SAY.error);
    const alreadyLinked = (await chatFor(input)) !== null;
    return issueCode(input, userId, alreadyLinked ? "Your Telegram is already linked. To move it to another chat, here is a new code. " : "");
  };

  const LinkAccount: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.link),
    handle: (input) => linkAccount(input),
  };

  const RepeatCode: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.repeatCode),
    handle: (input) => repeatCode(input),
  };

  const repeat = (input: HandlerInput): Response | Promise<Response> => {
    const { lastSpeech, lastReprompt, lastWasCode } = state(input);
    if (lastWasCode) return repeatCode(input);
    if (typeof lastSpeech !== "string" || lastSpeech === "") return ask(input, SAY.nothingToRepeat, SAY.whichTokenReprompt, "skip");
    const reprompt = typeof lastReprompt === "string" && lastReprompt !== "" ? lastReprompt : ssml(SAY.anythingElseReprompt);
    return converse(input, lastSpeech, reprompt, "skip");
  };

  const Repeat: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.RepeatIntent"),
    handle: (input) => repeat(input),
  };

  /**
   * The catch-all question intents. Alexa only passes the words after the
   * carrier phrase, so the carrier is put back first. A sentence that belongs to
   * a fixed intent (send the report, link, the code, a trade) but was filed here
   * is handed to that intent's own code: the agent never stands in for them.
   */
  const Question: RequestHandler = {
    canHandle: (input) => isIntent(input, ...QUESTION_INTENT_NAMES),
    handle: async (input) => {
      const deadline = clock() + deadlineMs;
      const question = buildQuestion(getIntentName(input.requestEnvelope), rawSlot(input, QUERY_SLOT));
      if (!question) return ask(input, SAY.whatQuestion, SAY.whatQuestionReprompt);
      const route = routeQuestion(question);
      switch (route.kind) {
        case "send_report":
          return sendReport(input, reportTokenFromSpeech(question));
        case "link":
          return linkAccount(input);
        case "code":
          return repeatCode(input);
        case "portfolio":
          return answer(input, SAY.portfolio);
        case "trade":
          // Trades need the amount and token slots and a spoken yes: only BuyIntent and SellIntent can start one.
          return ask(input, SAY.tradeHow(route.side), SAY.tradeHowReprompt);
        case "repeat":
          return repeat(input);
        case "help":
          return ask(input, SAY.help, SAY.whichTokenReprompt);
        case "check":
          return checkToken(input, route.token, deadline, question);
        case "agent":
          return askAgent(input, question, deadline);
      }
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

  /** Not understood: a short hint, and the session stays open. "Repeat" afterwards still means the last real answer. */
  const Fallback: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.FallbackIntent"),
    handle: (input) => ask(input, SAY.fallback, SAY.fallbackReprompt, "skip"),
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
        ? ask(input, SAY.fallback, SAY.fallbackReprompt, "skip")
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
    .addRequestHandlers(Launch, AskToken, Question, SendReport, Trade, Yes, No, Portfolio, LinkAccount, RepeatCode, Repeat, Help, Stop, Fallback, SessionEnded, Unhandled)
    .addRequestInterceptors((input) => {
      const type = getRequestType(input.requestEnvelope);
      logger.debug("alexa request", {
        type,
        intent: type === "IntentRequest" ? getIntentName(input.requestEnvelope) : undefined,
        locale: getLocale(input.requestEnvelope),
        newSession: input.requestEnvelope.session?.new,
      });
    })
    .addResponseInterceptors((input, response) => {
      // Trending tokens ride on the first response of a session ("open gecko guard" or a one-shot "ask gecko guard ...").
      // Alexa keeps them for that user for 30 minutes. Nothing is fetched here: with no list cached, none is sent.
      if (!trending || !response?.outputSpeech || input.requestEnvelope.session?.new !== true) return;
      const type = getRequestType(input.requestEnvelope);
      if (type !== "LaunchRequest" && type !== "IntentRequest") return;
      let directive: ReturnType<typeof trending.directive> = null;
      try {
        directive = trending.directive();
      } catch (err) {
        logger.warn("alexa: trending entities failed", { error: describeError(err) });
      }
      if (directive) response.directives = [...(response.directives ?? []), directive];
    })
    .addErrorHandlers(Errors)
    .withCustomUserAgent("gecko-guard");
  if (deps.skillId) builder.withSkillId(deps.skillId);
  return builder.create();
}
