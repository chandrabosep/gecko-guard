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
import { AgentError, type AgentAnswer, type CryptoAgent } from "../agent/agent.js";
import { AGENT_CALLS_PER_HOUR, RateLimiter, type AgentTurn } from "../agent/memory.js";
import { TOOL_NAMES } from "../agent/tools.js";
import type { AccountLinker } from "../linking/index.js";
import { silentLogger, type Logger } from "../logger.js";
import { isMintAddress } from "../resolve/classify.js";
import type { GeckoGuard, LookupResult } from "../service.js";
import { suggestionDeck, type Suggestion } from "./suggest.js";
import type { ProgressSender } from "./progress.js";
import { answerCard, cardDirective, hasContent, pairCard, portfolioCard, supportsApl, textCard, trendingCard, verdictCard, welcomeCard, type CardData } from "./apl.js";
import { settleWithin } from "./deadline.js";
import type { PhoneAnswer, PhoneNotifier } from "./phone.js";
import { buildQuestion, QUERY_SLOT, QUESTION_INTENT, QUESTION_INTENT_NAMES, reportTokenFromSpeech, routeQuestion, SEND_REPORT_RE, slotLooksLikeQuestion, toSpeech } from "./questions.js";
import { numberSlot, rawSlot, reportTokenSlot, resolvedSlot, tokenFromSpeech, tokenSlot, type ReportSlotStatus, type SpokenToken, type TokenLookups } from "./slots.js";
import type { TrendingEntities } from "./trending.js";
import { tradeReadback, voiceError, voiceNotFound, voicePortfolio, voiceVerdict, type TradeUnit, type VoiceTrade } from "./voice.js";

/**
 * The Alexa skill: a voice front-end on the same GeckoGuard service the
 * Telegram bot uses.
 *
 * Voice can look things up and can ask for a trade card to be sent to the
 * phone. It can never approve or execute one: anyone in the room can talk to a
 * speaker, so a trade only happens when the wallet's owner approves the card
 * in their own wallet app.
 */

/** Alexa allows about eight seconds. We answer by this point no matter what; the rest is for the trip back. */
export const VOICE_DEADLINE_MS = 7_000;
/**
 * A question that could not be answered by the deadline is worked on again in
 * the background, with this much time, while Alexa asks whether to go on.
 */
export const QUESTION_CONTINUE_MS = 20_000;
/** After this long without an answer, Alexa says it is working on it (src/alexa/progress.ts). */
export const PROGRESS_AFTER_MS = 2_000;
/** What it says. They take turns at random. */
export const ON_IT = ["I'm on it. One moment.", "Let me look that up. Hang on.", "Checking the live data. One moment."] as const;
/** How long that answer waits for a "yes" before it is forgotten. */
export const PENDING_ANSWER_MS = 2 * 60_000;
const MAX_PENDING_ANSWERS = 500;
/** How long a finished answer waits for Telegram to confirm delivery before saying "on its way" instead of "sent". */
export const DELIVERY_GRACE_MS = 1_200;
/**
 * How long the last thing someone asked about (a token, or a question the agent
 * answered) stays "the report" they mean in a later request, and how long a
 * report they could not get yet waits for them to link.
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
/** The remembered-topic map is bounded: beyond this many accounts the oldest entry goes. */
const MAX_RECENT_USERS = 500;
/** A remembered answer travels in the session attributes, so it is kept small. */
const MAX_ANSWER_CHARS = 1_500;
const MAX_ANSWER_TOKENS = 4;
/** Tools that look at one token or one name. An answer built only from these, with one token checked, is about that token: its report is the token's card. */
const ONE_TOKEN_TOOLS: ReadonlySet<string> = new Set([TOOL_NAMES.check, TOOL_NAMES.history, TOOL_NAMES.search]);

export const INTENTS = {
  ask: "AskTokenIntent",
  buy: "BuyIntent",
  sell: "SellIntent",
  portfolio: "PortfolioIntent",
  wallet: "ConnectWalletIntent",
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
   * The ticker of a Coingecko coin id. The TOKEN values in the interaction model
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
  /**
   * The tokens named in hints such as "for example: is Bonk safe?", read from the
   * Coingecko API (src/alexa/example.ts). They take turns. Absent or empty, hints name no token.
   */
  exampleTokens?: (() => readonly string[]) | null;
  /** Where a session starts in the rotation of examples. Default: Math.random. */
  random?: () => number;
  /**
   * Says a short line while a slow answer is still being worked on (src/alexa/progress.ts).
   * Without it a slow answer is preceded by silence.
   */
  progress?: ProgressSender | null;
  /** How long an answer may take before that line is said. Default PROGRESS_AFTER_MS. */
  progressAfterMs?: number;
  /** Public https origin of this server. With it the opening card shows the pictures served at /assets/alexa. */
  assetBaseUrl?: string | undefined;
  deadlineMs?: number;
  deliveryGraceMs?: number;
  now?: () => number;
}

/**
 * An answer the agent gave by voice, kept so that "send the report to my
 * telegram" straight after "what's trending on Solana" sends that answer and
 * not some token's card.
 */
interface RememberedAnswer {
  question: string;
  /** The answer as the agent wrote it, before it was cut down for speech. */
  text: string;
  toolsUsed: string[];
  /** Tokens the answer checked: enough for the "Full report" buttons under the message. */
  checked: Array<{ mint: string; symbol: string | null; name: string | null }>;
}

/** What "the report", "that" or "it" means when no token is named: whichever was talked about last. */
type Topic = { kind: "token"; token: SpokenToken } | { kind: "answer"; answer: RememberedAnswer; history: AgentTurn[] };

interface SessionState {
  pendingTrade?: VoiceTrade;
  /** The last token talked about, so "send the report to my telegram" knows which one. */
  lastToken?: SpokenToken;
  /** The last question the agent answered, for the same sentence said after a question. */
  lastAnswer?: RememberedAnswer;
  /** Which of the two is the more recent. Absent in a session that only ever had a token. */
  lastTopic?: Topic["kind"];
  /** What was said last, as SSML without the <speak> wrapper, so "repeat" can say it again. */
  lastSpeech?: string;
  lastReprompt?: string;
  /** The last thing said was a pairing code. "Repeat" then reads the code that is valid now, not a recording. */
  lastWasCode?: boolean;
  /** The last few questions and spoken answers, for follow-ups. */
  turns?: AgentTurn[];
  /** Where this session is in the rotation of examples, so no two hints give the same one. */
  hintAt?: number;
  /** "Say: link my telegram" has been said in this session. Once is enough. */
  linkHinted?: boolean;
}

/** "buy $5 of Bonk"; with no example token, the same order with the name left to the user. */
function tradeExample(side: "buy" | "sell", eg: string | null): string {
  return eg ? `${side} $5 of ${eg}` : `${side} $5 of a token, saying its name`;
}

/** What `converse` keeps for "repeat": the response, the response marked as a pairing code, or nothing. */
type Memo = "remember" | "code" | "skip";

/**
 * No token name is written here. `eg` is one of today's example tokens
 * (src/alexa/example.ts, read from the Coingecko API); with none to hand, a
 * hint is worded without one. `s` is a whole thing to say, dealt from the
 * deck in src/alexa/suggest.ts. Both change from one hint to the next, so the
 * skill does not repeat the same example all session.
 */
type Example = string | null;

const SAY = {
  welcome: (s: string) => `Welcome to Gecko Guard. Ask me about any Solana token, or anything about crypto. For example: ${s}?`,
  welcomeUnlinked: "To get full reports on your phone, say: link my telegram.",
  whichToken: (eg: Example) => `Which token should I check? ${eg ? `For example, say: is ${eg} safe?` : "Say its name or its ticker."}`,
  whichTokenReprompt: (eg: Example) => (eg ? `Tell me a token name, like ${eg}.` : "Tell me a token's name or its ticker."),
  help: (s: string, other: string) =>
    "I check how risky a Solana token looks, and answer questions about crypto, using data from the Coingecko API. " +
    `Just ask in your own words, like: ${s}? Or: ${other}? ` +
    "Say link my telegram to get full reports on your phone. " +
    "The rating is my own analysis, not financial advice. Which token should I check?",
  fallback: (s: string, other: string) => `Sorry, I didn't catch that. Just ask in your own words, like: ${s}, or ${other}. You can also say: send the report to my telegram.`,
  /** Once the long hint has been heard in a session, a short one with a fresh example. */
  fallbackAgain: (s: string) => `Sorry, I didn't catch that. You could ask: ${s}.`,
  fallbackReprompt: (s: string) => `Ask me anything about crypto, like: ${s}. Or say stop.`,
  whatQuestion: "What would you like to know? For example: what's trending on Solana?",
  whatQuestionReprompt: "Ask me about a token, or anything about crypto.",
  questionsOff: (eg: Example) => `I can only check tokens right now. ${eg ? `Ask me, for example: is ${eg} safe?` : "Name a token and ask whether it's safe."}`,
  questionsBusy: (eg: Example) =>
    `You've asked a lot of questions this hour, so I need a short break. I can still check a token: ${eg ? `is ${eg} safe?` : "name one and ask whether it's safe."}`,
  questionSlowLinked: "That one needs a few more seconds. Say yes to hear the answer. I'm also sending it to your Telegram.",
  questionSlowUnlinked: "That one needs a few more seconds. Say yes to hear the answer.",
  questionSlowReprompt: "Say yes to hear the answer, or ask me something else.",
  /** On the screen while a slow answer is still being worked on. */
  questionWorking: "Working on it. Say yes to hear the answer.",
  questionStillWorking: "Still working on it. Give me a moment, then say yes again.",
  questionSkipped: "Okay, I'll skip that one. What else would you like to know?",
  questionFailed: "Sorry, I couldn't answer that just now. Please try again, or ask me about a token.",
  tradeHow: (side: "buy" | "sell", eg: Example) =>
    `I never trade by myself. To send a ${side} request to your phone, say it as an order with an amount, like: ${tradeExample(side, eg)}.`,
  tradeHowReprompt: (eg: Example) => `Say, for example: ${tradeExample("buy", eg)}. Or ask me about a token.`,
  nothingToRepeat: (s: string) => `There's nothing to repeat yet. You can ask: ${s}?`,
  goodbye: "Goodbye.",
  anythingElse: "Anything else?",
  anythingElseReprompt: "You can ask about another token, or say stop.",
  portfolio: (eg: Example) => `Your portfolio is coming soon. For now I can check a token for you. ${eg ? `For example: is ${eg} safe?` : "Just name one."}`,
  portfolioLinkFirst: "To hear about your wallet, link your Telegram first. Say: link my telegram.",
  portfolioNoWallet: "You haven't connected a wallet yet. I've sent a link to your Telegram. Open it on your phone to connect one.",
  portfolioEmpty: "Your wallet is empty: I can't see any SOL or tokens in it.",
  portfolioFailed: "I couldn't load your wallet just now. Please try again in a moment.",
  portfolioSlow: "Your wallet is taking a while to load. I'll send the full list to your Telegram.",
  portfolioTail: "The full list is on your Telegram.",
  walletLinkFirst: "To connect a wallet, link your Telegram first. Say: link my telegram.",
  walletSent: "I've sent a link to your Telegram. Open it on your phone to connect your wallet. I never see your keys.",
  walletOnItsWay: "A link to connect your wallet is on its way to your Telegram.",
  walletUnavailable: "Connecting a wallet isn't switched on for this bot yet. The details are on your Telegram.",
  walletFailed: "I couldn't reach your Telegram just now. Please try again.",
  linkFirst: "To buy or sell by voice, link your Telegram first. Say: link my telegram.",
  linkFirstReprompt: "Say link my telegram, and I'll give you a code.",
  tooManyCodes: "You've asked for a lot of codes. Please try again in a few minutes.",
  codeReprompt: "To hear the code again, say: what's the code. Or ask me about a token.",
  codeNotNeeded: "Your Telegram is already linked, so you don't need a code.",
  codeExpired: "That code has run out. Here is a new one. ",
  confirmReprompt: "Say yes to send it to your phone, or no to cancel.",
  nothingToConfirm: (s: string) => `There's nothing waiting for a yes or no. You can ask: ${s}?`,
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
  whichReport: (eg: Example) => `Which token's report should I send? Say, for example: send the ${eg ?? "report for a token, by its name,"} ${eg ? "report " : ""}to my telegram.`,
  answerSent: "I've sent that to your Telegram.",
  answerOnItsWay: "The full answer is on its way to your Telegram.",
  answerFailed: "I couldn't send that to your Telegram just now.",
  tokenReportSent: (token: string) => `I've sent the full ${token} report to your Telegram.`,
  tokenReportAndListSent: (token: string) => `I've sent the full ${token} report and the ranked list to your Telegram.`,
  tokenReportOnItsWay: (token: string) => `The full ${token} report is on its way to your Telegram.`,
  slow: (token: string) => `Checking ${token} is taking longer than usual.`,
  slowButComing: "I'll send the full report to your Telegram as soon as it's ready.",
} as const;

/**
 * Escapes text for SSML. Everything spoken goes through this unless it is SSML we built ourselves.
 * "Coingecko" is written as one word, the way the brand writes it, and said as two.
 */
export function ssml(text: string): string {
  return text.replace(/Coingecko/g, "Coin Gecko").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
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
function converse(input: HandlerInput, speech: string, reprompt: string, memo: Memo = "remember", card?: CardData): Response {
  if (memo !== "skip") {
    const { lastWasCode: _previous, ...rest } = state(input);
    setState(input, { ...rest, lastSpeech: speech, lastReprompt: reprompt, ...(memo === "code" ? { lastWasCode: true } : {}) });
  }
  const builder = input.responseBuilder.speak(speech).reprompt(reprompt);
  if (card && hasContent(card) && supportsApl(input)) builder.addDirective(cardDirective(card));
  return builder.getResponse();
}

/** Ends a one-shot request; in an open conversation, asks what is next. */
function answer(input: HandlerInput, text: string, card?: CardData): Response {
  if (isOneShot(input)) {
    const builder = input.responseBuilder.speak(ssml(text)).withShouldEndSession(true);
    if (card && hasContent(card) && supportsApl(input)) builder.addDirective(cardDirective(card));
    return builder.getResponse();
  }
  return converse(input, ssml(`${text} ${SAY.anythingElse}`), ssml(SAY.anythingElseReprompt), "remember", card);
}

/** Asks a question and keeps the session open for the reply. */
function ask(input: HandlerInput, text: string, reprompt: string, memo: Memo = "remember", card?: CardData): Response {
  return converse(input, ssml(text), ssml(reprompt), memo, card);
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

const shortText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

/** An answer read back from session attributes. They arrive in the request, so the shape is checked before use. */
function rememberedAnswer(value: unknown): RememberedAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const { question, text, toolsUsed, checked } = value as Record<string, unknown>;
  if (!shortText(question, MAX_VOICE_TURN_CHARS) || question.trim() === "") return null;
  if (!shortText(text, MAX_ANSWER_CHARS) || text.trim() === "") return null;
  const tokens: RememberedAnswer["checked"] = [];
  for (const item of Array.isArray(checked) ? checked.slice(0, MAX_ANSWER_TOKENS) : []) {
    if (typeof item !== "object" || item === null) continue;
    const { mint, symbol, name } = item as Record<string, unknown>;
    if (typeof mint !== "string" || !isMintAddress(mint)) continue;
    tokens.push({ mint, symbol: shortText(symbol, 64) ? symbol : null, name: shortText(name, 64) ? name : null });
  }
  return {
    question,
    text,
    toolsUsed: Array.isArray(toolsUsed) ? toolsUsed.filter((tool): tool is string => shortText(tool, 40)).slice(0, 8) : [],
    checked: tokens,
  };
}

/** A remembered answer in the shape the phone takes. */
function phoneAnswerOf(answer: RememberedAnswer): PhoneAnswer {
  return { text: answer.text, toolsUsed: answer.toolsUsed, checked: answer.checked.map((facts) => ({ assessed: { facts } })) };
}

/** How a "send the report" request reached the skill, for the log. Words only: nothing that identifies anyone. */
interface SendReportVia {
  /** Its own intent, or a whole sentence Alexa filed under AskTokenIntent's {token} or a question intent. */
  source: "intent" | "ask_slot" | "question";
  /** How the {token} slot was read. A sentence has no slot of its own: "named" when it names a token, "none" when it does not. */
  slot: ReportSlotStatus | "named" | "none";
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

/** A question the agent is still answering, kept until the user says whether to hear it. */
interface PendingAnswer {
  question: string;
  history: AgentTurn[];
  work: Promise<AgentAnswer>;
  /** When the extra time started. */
  at: number;
}

function sessionIdOf(input: HandlerInput): string | null {
  const id = input.requestEnvelope.session?.sessionId;
  return typeof id === "string" && id !== "" ? id : null;
}

function userIdOf(input: HandlerInput): string | null {
  try {
    return getUserId(input.requestEnvelope) || null;
  } catch {
    return null;
  }
}

const CURRENCY_UNITS: Record<string, TradeUnit> = { USD: "USD", USDC: "USDC", SOL: "SOL" };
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
  const random = deps.random ?? Math.random;
  const progress = deps.progress ?? null;
  const progressAfterMs = deps.progressAfterMs ?? PROGRESS_AFTER_MS;
  /**
   * "I'm on it": said once if `work` is still going after a couple of seconds,
   * so a slow lookup is not met with silence. It never fails or delays the answer.
   */
  const onIt = (input: HandlerInput, work: Promise<unknown>): void => {
    if (!progress) return;
    const timer = setTimeout(() => {
      const line = ON_IT[Math.floor(random() * ON_IT.length) % ON_IT.length] ?? ON_IT[0];
      progress(input, line).catch((err: unknown) => logger.debug("alexa: could not say it is working on it", { error: describeError(err) }));
    }, progressAfterMs);
    const done = () => clearTimeout(timer);
    work.then(done, done);
  };
  /** Today's example tokens. A hint must never fail a response, so a provider that throws counts as none. */
  const exampleTokens = (): readonly string[] => {
    try {
      return deps.exampleTokens?.() ?? [];
    } catch {
      return [];
    }
  };
  /** This session's place in the rotation, moved on by `count`. A new session starts at a random place. */
  const turn = (input: HandlerInput, count = 1): number => {
    const current = state(input);
    const at = current.hintAt ?? Math.floor(random() * 1_000);
    setState(input, { ...current, hintAt: at + count });
    return at;
  };
  /** The next example token, or null when the API has given none. */
  const tok = (input: HandlerInput): string | null => {
    const tokens = exampleTokens();
    return tokens.length > 0 ? (tokens[turn(input) % tokens.length] ?? null) : null;
  };
  /** The next `count` things to say, each of a different kind from the one before. */
  const hints = (input: HandlerInput, count: number): Suggestion[] => {
    const deck = suggestionDeck(exampleTokens(), { questions: agent !== null });
    const take = Math.min(count, deck.length);
    const at = turn(input, take);
    return Array.from({ length: take }, (_, i) => deck[(at + i) % deck.length]).filter((item): item is Suggestion => item !== undefined);
  };
  const hint = (input: HandlerInput): string => hints(input, 1)[0]?.say ?? "what's in my wallet";
  /** The long hint the first time in a session, a short one after. */
  const fallback = (input: HandlerInput): Response => {
    if (state(input).hintAt !== undefined) return ask(input, SAY.fallbackAgain(hint(input)), SAY.fallbackReprompt(hint(input)), "skip");
    const [first, second] = hints(input, 2);
    const one = first?.say ?? "what's in my wallet";
    return ask(input, second ? SAY.fallback(one, second.say) : SAY.fallbackAgain(one), SAY.fallbackReprompt(hint(input)), "skip");
  };
  /** "Say: link my telegram", the first time it comes up in a session; nothing after. */
  const linkHint = (input: HandlerInput, text: string): string => {
    const current = state(input);
    if (current.linkHinted) return "";
    setState(input, { ...current, linkHinted: true });
    return ` ${text}`;
  };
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
   * The last token each account asked about, and the last question the agent
   * answered for it. A one-shot request closes its session, so "Alexa, ask Gecko
   * Guard to send the report to my telegram" a minute later has no session to
   * look in. Memory only, and short-lived.
   */
  interface Recent {
    token?: { value: SpokenToken; at: number; awaitingLink: boolean };
    answer?: { value: RememberedAnswer; history: AgentTurn[]; at: number };
  }
  const recent = new Map<string, Recent>();
  const lastNoted = (entry: Recent): number => Math.max(entry.token?.at ?? 0, entry.answer?.at ?? 0);

  /** Adds to what is remembered for an account, dropping accounts that have gone quiet. */
  const remember = (input: HandlerInput, update: (now: number) => Recent): void => {
    const userId = userIdOf(input);
    if (!userId) return;
    const now = clock();
    for (const [key, entry] of recent) if (now - lastNoted(entry) > RECENT_TOKEN_MS) recent.delete(key);
    const earlier = recent.get(userId);
    recent.delete(userId);
    if (recent.size >= MAX_RECENT_USERS) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
    recent.set(userId, { ...earlier, ...update(now) });
  };

  /** Remembers the token for this session and this account. `awaitingLink`: the user wants its report but is not linked yet. */
  const noteToken = (input: HandlerInput, token: SpokenToken, awaitingLink = false): void => {
    setState(input, { ...state(input), lastToken: token, lastTopic: "token" });
    remember(input, (at) => ({ token: { value: token, at, awaitingLink } }));
  };

  /** Remembers an agent answer the same way. `history` is the conversation before it, which the question may lean on. */
  const noteAnswer = (input: HandlerInput, answer: RememberedAnswer, history: AgentTurn[]): void => {
    setState(input, { ...state(input), lastAnswer: answer, lastTopic: "answer" });
    remember(input, (at) => ({ answer: { value: answer, history, at } }));
  };

  /** What was talked about last: in this session, else by this account in the last few minutes. */
  const lastTopic = (input: HandlerInput): Topic | null => {
    const current = state(input);
    const token = isSpokenToken(current.lastToken) ? current.lastToken : null;
    const answered = rememberedAnswer(current.lastAnswer);
    if (answered && (current.lastTopic === "answer" || !token)) {
      // The turns before the question. Its own turn is left out: the agent is about to be asked it again.
      return { kind: "answer", answer: answered, history: voiceTurns(current.turns).filter((turn) => turn.user !== answered.question) };
    }
    if (token) return { kind: "token", token };

    const userId = userIdOf(input);
    const entry = userId ? recent.get(userId) : undefined;
    if (!entry) return null;
    const now = clock();
    const fresh = (at: number | undefined): at is number => at !== undefined && now - at <= RECENT_TOKEN_MS;
    const tokenAt = entry.token?.at;
    const answerAt = entry.answer?.at;
    if (entry.answer && fresh(answerAt) && !(fresh(tokenAt) && tokenAt > answerAt)) {
      return { kind: "answer", answer: entry.answer.value, history: entry.answer.history };
    }
    return entry.token && fresh(tokenAt) ? { kind: "token", token: entry.token.value } : null;
  };

  // A report the user could not get because they were not linked goes out as soon as they link.
  // It only ever goes to the chat that just redeemed this account's own code, once, within the window.
  linker.onLinked?.(async ({ alexaUserId, chatId }) => {
    const entry = recent.get(alexaUserId)?.token;
    if (!entry?.awaitingLink || clock() - entry.at > RECENT_TOKEN_MS) return;
    entry.awaitingLink = false;
    try {
      const found = await lookupSpoken(entry.value);
      if (found.kind === "assessed") await deliverReport(chatId, found);
    } catch (err) {
      logger.warn("alexa: could not send the waiting report after linking", { error: describeError(err) });
    }
  });

  /**
   * "Send that to my telegram" after a question: the answer, in writing. What
   * was spoken is a sentence or two, so the agent is asked again on the chat
   * profile for the full version, which arrives when it is ready. If that fails,
   * or there is no agent or no allowance left for it, the answer that was spoken
   * is sent as it was written.
   */
  const sendAnswer = async (input: HandlerInput, chatId: number, topic: Extract<Topic, { kind: "answer" }>, deadline: number): Promise<Response> => {
    const { question } = topic.answer;
    const sendSpoken = (): Promise<void> => phone.sendAnswer(chatId, question, phoneAnswerOf(topic.answer));
    const userId = userIdOf(input);
    if (agent && (!userId || agentLimit.take(userId).ok)) {
      void agent
        .ask({ text: question, history: topic.history, profile: "chat" })
        .then((reply) => (reply.source === "agent" && reply.text.trim() !== "" ? phone.sendAnswer(chatId, question, reply) : sendSpoken()))
        .catch(async (err: unknown) => {
          logger.warn("alexa: could not write the answer out in full, sending it as it was spoken", { error: describeError(err) });
          await sendSpoken().catch((again: unknown) => logger.error("alexa: could not send answer to Telegram", { error: describeError(again) }));
        });
      return answer(input, SAY.answerOnItsWay);
    }
    const delivery = await settleWithin(sendSpoken(), Math.min(graceMs, deadline - clock()));
    if (delivery.status === "timeout") return answer(input, SAY.answerOnItsWay);
    if (delivery.status === "error") {
      logger.error("alexa: could not send answer to Telegram", { error: describeError(delivery.error) });
      return answer(input, SAY.answerFailed);
    }
    return answer(input, SAY.answerSent);
  };

  /**
   * "Send the report to my telegram". A token named in the request gets its
   * report. With none named, it is whatever was talked about last: a token's
   * report, or the answer to a question.
   */
  const sendReport = async (input: HandlerInput, named: SpokenToken | null, via: SendReportVia): Promise<Response> => {
    const deadline = clock() + deadlineMs;
    const topic: Topic | null = named ? { kind: "token", token: named } : lastTopic(input);
    const chatId = await chatFor(input);
    logger.debug("alexa: send report", {
      source: via.source,
      slot: via.slot,
      topic: named ? "named_token" : topic ? `last_${topic.kind}` : "none",
      linked: chatId !== null,
    });
    if (chatId === null) {
      if (topic?.kind !== "token") return ask(input, SAY.sendUnlinked, SAY.linkFirstReprompt);
      noteToken(input, topic.token, true);
      return ask(input, SAY.sendUnlinkedToken(topic.token.spoken), SAY.linkFirstReprompt);
    }
    if (!topic) return ask(input, SAY.whichReport(tok(input)), SAY.whichTokenReprompt(tok(input)));
    if (topic.kind === "answer") return sendAnswer(input, chatId, topic, deadline);
    const { token } = topic;
    noteToken(input, token);

    const work = lookupSpoken(token);
    onIt(input, work);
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
    return converse(input, speech, ssml(SAY.codeReprompt), "code", pairCard({ code, botUsername: deps.botUsername, expires, assetBaseUrl: deps.assetBaseUrl }));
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
      // The first of these is spoken; all of them are on the card. Without a card of our own, a screen shows Alexa's stock title page.
      const examples = hints(input, linked ? 4 : 3);
      const text = `${SAY.welcome(examples[0]?.say ?? "what's in my wallet")}${linked ? "" : linkHint(input, SAY.welcomeUnlinked)}`;
      return ask(input, text, SAY.whichTokenReprompt(tok(input)), "remember", welcomeCard({ linked, assetBaseUrl: deps.assetBaseUrl, examples }));
    },
  };

  /** The deterministic verdict for one token, spoken, with the full card sent to a linked phone. */
  const checkToken = async (input: HandlerInput, token: SpokenToken, deadline: number, question?: string): Promise<Response> => {
    const chatId = await chatFor(input);
    const work = lookupSpoken(token);
    onIt(input, work);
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
    if (found.kind === "empty") return ask(input, SAY.whichToken(tok(input)), SAY.whichTokenReprompt(tok(input)));
    if (found.kind === "not_found") {
      // It read like "is X safe" but X is no token ("how risky is the bonk ecosystem"): let the agent take the question.
      if (question !== undefined && agent) return askAgent(input, question, deadline);
      return answer(input, voiceNotFound(token.spoken));
    }

    const shared = found.query !== null && found.ranked.length > 1;
    const verdict = voiceVerdict({ assessed: found.assessed, query: found.query, sameNameCount: found.ranked.length });
    const card = verdictCard(found.assessed, found.ranked.length);
    // Unlinked: the report waits a few minutes, and goes out by itself if the user links in that time.
    noteToken(input, token, chatId === null);
    if (chatId === null) return answer(input, `${verdict}${linkHint(input, SAY.reportUnlinked)}`, card);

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
    return answer(input, `${verdict} ${tail}`, card);
  };

  /**
   * Speaks an agent answer and remembers it, so a follow-up and "send the
   * report" have something to refer to. Null when there is nothing to say.
   */
  const sayAnswer = (input: HandlerInput, question: string, history: AgentTurn[], reply: AgentAnswer): Response | null => {
    const spoken = toSpeech(reply.text);
    if (spoken === "") return null;
    // What "send the report" means next. An answer about one token ("how has bonk done this week"): that token's
    // report. Anything wider (what is trending, a comparison, how something works): the answer itself, even if a
    // token was checked along the way.
    const [checked] = reply.checked;
    const aboutOneToken = checked !== undefined && reply.checked.length === 1 && reply.toolsUsed.every((tool) => ONE_TOKEN_TOOLS.has(tool));
    const said = aboutOneToken ? tokenFromSpeech(checked.query ?? checked.assessed.facts.symbol ?? checked.assessed.facts.name ?? "") : null;
    if (said) noteToken(input, said);
    else if (reply.source === "agent") {
      const tokens = reply.checked.slice(0, MAX_ANSWER_TOKENS).map(({ assessed: { facts } }) => ({ mint: facts.mint, symbol: facts.symbol, name: facts.name }));
      noteAnswer(
        input,
        { question: question.slice(0, MAX_VOICE_TURN_CHARS), text: reply.text.trim().slice(0, MAX_ANSWER_CHARS), toolsUsed: reply.toolsUsed.slice(0, 8), checked: tokens },
        history,
      );
    }
    setState(input, { ...state(input), turns: [...history, { user: question, assistant: spoken }].slice(-MAX_VOICE_TURNS) });
    logger.debug("alexa: agent answer", { source: reply.source, tools: reply.toolsUsed, ms: reply.ms });
    // Every answer brings its own card, so the screen never keeps showing the one before.
    const card = answerCard({
      question,
      spoken,
      checked: reply.checked,
      trendingTokens: reply.trendingTokens,
      display: reply.display,
      imageOfMint: (mint) => trending?.token(mint)?.imageUrl,
    });
    return converse(input, ssml(`${spoken} ${SAY.anythingElse}`), ssml(SAY.anythingElseReprompt), "remember", card);
  };

  /** Questions still being answered after Alexa had to reply, by session. Memory only: a promise cannot go in the session. */
  const pendingAnswers = new Map<string, PendingAnswer>();

  const keepPending = (sessionId: string, pending: PendingAnswer): void => {
    for (const [id, old] of pendingAnswers) if (clock() - old.at > PENDING_ANSWER_MS) pendingAnswers.delete(id);
    if (pendingAnswers.size >= MAX_PENDING_ANSWERS) pendingAnswers.clear();
    pendingAnswers.set(sessionId, pending);
  };

  /** The answer this session is waiting on, if it is still fresh. */
  const pendingFor = (input: HandlerInput): PendingAnswer | null => {
    const sessionId = sessionIdOf(input);
    const pending = sessionId ? pendingAnswers.get(sessionId) : undefined;
    if (!pending) return null;
    if (clock() - pending.at <= PENDING_ANSWER_MS) return pending;
    pendingAnswers.delete(sessionId!);
    return null;
  };

  const dropPending = (input: HandlerInput): void => {
    const sessionId = sessionIdOf(input);
    if (sessionId) pendingAnswers.delete(sessionId);
  };

  /** "Yes" after "say yes to hear the answer": the answer if it is ready, a short wait if it nearly is. */
  const sayPending = async (input: HandlerInput, pending: PendingAnswer, deadline: number): Promise<Response> => {
    const settled = await settleWithin(pending.work, deadline - clock());
    if (settled.status === "timeout") return ask(input, SAY.questionStillWorking, SAY.questionSlowReprompt);
    dropPending(input);
    const said = settled.status === "done" ? sayAnswer(input, pending.question, pending.history, settled.value) : null;
    if (said) return said;
    logger.warn("alexa: the continued answer failed", { error: settled.status === "error" ? describeError(settled.error) : "empty answer" });
    return ask(input, SAY.questionFailed, SAY.whichTokenReprompt(tok(input)));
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
   * Coingecko API. It has to answer inside the voice deadline. If it cannot,
   * the request is cancelled, Alexa says so, and a linked user gets the full
   * answer in Telegram.
   */
  const askAgent = async (input: HandlerInput, question: string, deadline: number): Promise<Response> => {
    if (!agent) return ask(input, SAY.questionsOff(tok(input)), SAY.whichTokenReprompt(tok(input)));
    const userId = userIdOf(input);
    if (userId && !agentLimit.take(userId).ok) return ask(input, SAY.questionsBusy(tok(input)), SAY.whichTokenReprompt(tok(input)));

    // A new question replaces one that was still being worked on.
    dropPending(input);
    const chatId = await chatFor(input);
    const history = voiceTurns(state(input).turns);
    const controller = new AbortController();
    const budget = deadline - clock() - AGENT_VOICE_MARGIN_MS;
    const work = agent.ask({ text: question, history, profile: "voice", timeoutMs: budget, signal: controller.signal });
    onIt(input, work);
    const settled = await settleWithin(work, deadline - clock());

    if (settled.status === "done") {
      const said = sayAnswer(input, question, history, settled.value);
      if (said) return said;
    }

    const timedOut = settled.status === "timeout" || (settled.status === "error" && settled.error instanceof AgentError && settled.error.kind === "timeout");
    if (!timedOut) {
      logger.warn("alexa: agent failed", { error: settled.status === "error" ? describeError(settled.error) : "empty answer" });
      return ask(input, SAY.questionFailed, SAY.whichTokenReprompt(tok(input)));
    }
    // Stop the voice-sized attempt. The tool data it fetched stays cached for the next one.
    controller.abort();
    work.catch(() => undefined);
    logger.warn("alexa: question passed the voice deadline", { deadlineMs, linked: chatId !== null });
    // Keep going in the background with more time, and offer the answer: by the time "yes" is heard it is usually ready.
    const sessionId = sessionIdOf(input);
    if (sessionId) {
      const later = agent.ask({ text: question, history, profile: "voice", timeoutMs: QUESTION_CONTINUE_MS });
      later.catch(() => undefined);
      keepPending(sessionId, { question, history, work: later, at: clock() });
      // "Yes" now means this answer, not a trade asked about earlier.
      const { pendingTrade: _dropped, ...rest } = state(input);
      setState(input, rest);
    }
    if (chatId !== null) answerOnPhone(chatId, question, history);
    return ask(input, chatId === null ? SAY.questionSlowUnlinked : SAY.questionSlowLinked, SAY.questionSlowReprompt, "remember", textCard(question, SAY.questionWorking));
  };

  const AskToken: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.ask),
    handle: async (input) => {
      const deadline = clock() + deadlineMs;
      // With a bare {token} sample in the model, Alexa sometimes files a whole sentence under the slot.
      const heard = rawSlot(input, "token");
      const unmatched = heard !== undefined && !resolvedSlot(input, "token");
      if (heard && unmatched && SEND_REPORT_RE.test(heard.toLowerCase())) {
        const named = reportTokenFromSpeech(heard);
        return sendReport(input, named, { source: "ask_slot", slot: named ? "named" : "none" });
      }
      // A whole question in the slot ("trending on solana today") is the agent's to answer, not a token to look up.
      if (heard && unmatched && agent && slotLooksLikeQuestion(heard)) return askAgent(input, heard, deadline);
      const token = tokenSlot(input, lookups);
      if (!token) return ask(input, SAY.whichToken(tok(input)), SAY.whichTokenReprompt(tok(input)));
      return checkToken(input, token, deadline);
    },
  };

  /** Reads the trade slots. Returns the trade, or the question to ask when something is missing. */
  const readTrade = (input: HandlerInput, side: "buy" | "sell"): { trade: VoiceTrade } | { question: string } => {
    const token = tokenSlot(input, lookups);
    const example = tradeExample(side, tok(input));
    if (!token) return { question: `Which token do you want to ${side}? Say, for example: ${example}.` };

    const base = { side, tokenSpoken: token.spoken, tokenDisplay: token.display, tokenQuery: token.queries[0] ?? token.spoken };
    const portion = side === "sell" ? resolvedSlot(input, "portion") : undefined;
    const amount = numberSlot(input, "amount");
    const percent = portion ? PORTIONS[portion.id.toUpperCase()] : undefined;
    if (amount === undefined && percent !== undefined) return { trade: { ...base, amount: percent, unit: "PERCENT" } };

    const how = side === "buy" ? `buy $5 of ${token.spoken}` : `sell $5 of ${token.spoken}, or sell all my ${token.spoken}`;
    if (amount === undefined) return { question: `How much ${token.spoken} do you want to ${side}? Say, for example: ${how}.` };
    if (amount > MAX_TRADE_AMOUNT) return { question: `That amount is too large for me. Say, for example: ${how}.` };

    const currency = resolvedSlot(input, "currency");
    const saidCurrency = rawSlot(input, "currency");
    if (saidCurrency && !currency) {
      return { question: `I can take amounts in dollars, U S D C or SOL. Say, for example: ${how}.` };
    }
    const unit = currency ? CURRENCY_UNITS[currency.id.toUpperCase()] : "TOKEN";
    if (!unit) return { question: `I can take amounts in dollars, U S D C or SOL. Say, for example: ${how}.` };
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
      // "Yes" now means this trade, not an answer that was still on its way.
      dropPending(input);
      setState(input, { ...state(input), pendingTrade: read.trade });
      return ask(input, tradeReadback(read.trade), SAY.confirmReprompt);
    },
  };

  const Yes: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.YesIntent"),
    handle: async (input) => {
      const deadline = clock() + deadlineMs;
      const pending = pendingFor(input);
      if (pending) return sayPending(input, pending, deadline);
      const { pendingTrade: trade, ...rest } = state(input);
      if (!trade) return ask(input, SAY.nothingToConfirm(hint(input)), SAY.whichTokenReprompt(tok(input)));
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
      switch (sent.value) {
        case "needs_wallet":
          return answer(input, `You need to connect a wallet first. I've sent a link to your Telegram. Nothing was ${done}.`);
        case "refused":
          return answer(input, `I couldn't prepare that trade, and I've sent the reason to your Telegram. Nothing was ${done}.`);
        case "unavailable":
          return answer(input, `Trading isn't switched on for this bot yet, so nothing was ${done}. The details are on your Telegram.`);
        case "card":
          // A trade card with approval buttons is on the phone. Only the wallet app can approve it.
          return answer(input, `I've sent it to your phone for approval. Nothing is ${done} until you approve it in your wallet.`);
        default:
          // No trade desk behind the phone: what arrived is a note of the request.
          return answer(input, `I've sent it to your Telegram. Trading isn't switched on for this bot, so nothing has been ${done}.`);
      }
    },
  };

  const No: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.NoIntent"),
    handle: (input) => {
      if (pendingFor(input)) {
        dropPending(input);
        return ask(input, SAY.questionSkipped, SAY.whatQuestionReprompt);
      }
      const { pendingTrade, ...rest } = state(input);
      setState(input, rest);
      if (pendingTrade) return answer(input, SAY.cancelled);
      return input.responseBuilder.speak(ssml(SAY.goodbye)).withShouldEndSession(true).getResponse();
    },
  };

  /** "What's in my wallet": the total and the three biggest holdings aloud, the full list on the phone. */
  const portfolio = async (input: HandlerInput): Promise<Response> => {
    const deadline = clock() + deadlineMs;
    if (!phone.sendPortfolio) return answer(input, SAY.portfolio(tok(input)));
    const chatId = await chatFor(input);
    if (chatId === null) return ask(input, SAY.portfolioLinkFirst, SAY.linkFirstReprompt);
    const loaded = await settleWithin(phone.sendPortfolio(chatId), deadline - clock());
    if (loaded.status === "error") {
      logger.error("alexa: portfolio failed", { error: describeError(loaded.error) });
      return answer(input, SAY.portfolioFailed);
    }
    if (loaded.status === "timeout") return answer(input, SAY.portfolioSlow);
    switch (loaded.value.kind) {
      case "no_wallet":
        return answer(input, SAY.portfolioNoWallet);
      case "empty":
        return answer(input, SAY.portfolioEmpty);
      case "failed":
        return answer(input, SAY.portfolioFailed);
      case "ok":
        return answer(input, `${voicePortfolio(loaded.value)} ${SAY.portfolioTail}`, portfolioCard(loaded.value));
    }
  };

  const Portfolio: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.portfolio),
    handle: (input) => portfolio(input),
  };

  /** "Connect my wallet": the link goes to the phone, because a wallet can only be connected from the wallet app. */
  const connectWallet = async (input: HandlerInput): Promise<Response> => {
    const deadline = clock() + deadlineMs;
    if (!phone.sendWalletConnect) return answer(input, SAY.portfolio(tok(input)));
    const chatId = await chatFor(input);
    if (chatId === null) return ask(input, SAY.walletLinkFirst, SAY.linkFirstReprompt);
    const sent = await settleWithin(phone.sendWalletConnect(chatId), deadline - clock());
    if (sent.status === "error") {
      logger.error("alexa: could not send the wallet link to Telegram", { error: describeError(sent.error) });
      return answer(input, SAY.walletFailed);
    }
    if (sent.status === "timeout") return answer(input, SAY.walletOnItsWay);
    return answer(input, sent.value ? SAY.walletSent : SAY.walletUnavailable);
  };

  const ConnectWallet: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.wallet),
    handle: (input) => connectWallet(input),
  };

  const SendReport: RequestHandler = {
    canHandle: (input) => isIntent(input, INTENTS.sendReport),
    handle: (input) => {
      // "send the report to my telegram" can arrive with "the report" in {token}: that names no token.
      const { token, status } = reportTokenSlot(input, lookups);
      return sendReport(input, token, { source: "intent", slot: status });
    },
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
    if (typeof lastSpeech !== "string" || lastSpeech === "") return ask(input, SAY.nothingToRepeat(hint(input)), SAY.whichTokenReprompt(tok(input)), "skip");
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
        case "send_report": {
          const named = reportTokenFromSpeech(question);
          return sendReport(input, named, { source: "question", slot: named ? "named" : "none" });
        }
        case "link":
          return linkAccount(input);
        case "code":
          return repeatCode(input);
        case "wallet":
          return connectWallet(input);
        case "portfolio":
          return portfolio(input);
        case "trade":
          // Trades need the amount and token slots and a spoken yes: only BuyIntent and SellIntent can start one.
          return ask(input, SAY.tradeHow(route.side, tok(input)), SAY.tradeHowReprompt(tok(input)));
        case "repeat":
          return repeat(input);
        case "help":
          return ask(input, SAY.help(hint(input), hint(input)), SAY.whichTokenReprompt(tok(input)));
        case "check":
          return checkToken(input, route.token, deadline, question);
        case "agent":
          return askAgent(input, question, deadline);
      }
    },
  };

  const Help: RequestHandler = {
    canHandle: (input) => isIntent(input, "AMAZON.HelpIntent"),
    handle: (input) => ask(input, SAY.help(hint(input), hint(input)), SAY.whichTokenReprompt(tok(input))),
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
    handle: (input) => fallback(input),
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
        ? fallback(input)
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
    .addRequestHandlers(Launch, AskToken, Question, SendReport, Trade, Yes, No, Portfolio, ConnectWallet, LinkAccount, RepeatCode, Repeat, Help, Stop, Fallback, SessionEnded, Unhandled)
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
