import { InlineKeyboard } from "grammy";
import type { VoiceTrade } from "../alexa/voice.js";
import { CoinGeckoError } from "../coingecko/client.js";
import { TokenNotFoundError } from "../coingecko/tokenFacts.js";
import { formatAge, formatChangePct, formatCount, formatSharePct, formatUsd, shortAddress } from "../format.js";
import type { Intent } from "../llm/types.js";
import type { Candidate } from "../resolve/rank.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import type { ReasonLevel, RiskReason, Verdict } from "../risk/types.js";
import { tokenLabel, type TokenCheck } from "../service.js";
import type { TokenFacts, TriState } from "../types.js";
import type { Banner } from "./banner.js";
import { callbackData } from "./callbacks.js";

/**
 * Message texts and keyboards. Pure functions: no Telegram calls here, so
 * they can be unit-tested. All text is Telegram HTML; anything that came
 * from an API or the user goes through `esc`.
 */

export interface OutMessage {
  text: string;
  keyboard?: InlineKeyboard;
  /** A picture shown above the text (src/bot/banner.ts). */
  banner?: Banner;
}

/**
 * Attribution, per https://brand.coingecko.com/resources/attribution-guide:
 * "Powered by Coingecko API" linked to the API page covers both Coingecko and
 * on-chain (GeckoTerminal) data. Shown under every message that carries data.
 */
export const COINGECKO_API_URL = "https://www.coingecko.com/en/api/";
export const ATTRIBUTION_HTML = `Data: Powered by <a href="${COINGECKO_API_URL}">Coingecko API</a>`;
export const RATING_NOTE = "Risk rating is Gecko Guard's own analysis, not financial advice.";
export const DATA_FOOTER = `${ATTRIBUTION_HTML}\n${RATING_NOTE}`;

export const TELEGRAM_MESSAGE_LIMIT = 4096;

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const VERDICT = VERDICT_DISPLAY;

export function verdictEmoji(verdict: Verdict): string {
  return VERDICT[verdict].emoji;
}

// ------------------------------------------------------------ static texts

const EXAMPLES = [
  "<code>BONK</code>",
  "<code>is WIF safe?</code>",
  "<code>/check PEPE</code>",
  "or paste a token's contract address",
].join("\n• ");

export interface StartOptions {
  /** True when wallets, portfolio and trades are switched on. */
  wallet?: boolean;
}

export function startMessage(firstName?: string, options: StartOptions = {}): OutMessage {
  const hello = firstName ? `Hi ${esc(firstName)}! ` : "Hi! ";
  const closing = options.wallet
    ? "Connect a wallet with /wallet to see your portfolio, and to buy or sell: I prepare the trade and show you a live quote, " +
      "and it only happens if you approve it in your own wallet app. I never hold your keys and can't move your money. Send /help for more."
    : "I only look things up. I can't move your money. Send /help for more.";
  return {
    banner: "welcome",
    text:
      `${hello}I'm <b>Gecko Guard</b> 🦎\n\n` +
      "Tell me the name of any Solana token and I'll explain in plain English how risky it looks, " +
      "with a simple 🟢 🟡 🔴 rating.\n\n" +
      `Try one of these:\n• ${EXAMPLES}\n\n` +
      "Lots of tokens share the same name. When that happens I show you the most established one first " +
      "and list the look-alikes, each with its contract address.\n\n" +
      closing,
  };
}

const QUESTION_EXAMPLES = [
  "<code>are whales buying or selling JUP?</code>",
  "<code>who made the most on WIF?</code>",
  "<code>any news on JUP?</code>",
  "<code>what's new on Solana today?</code>",
  "<code>how is the market feeling?</code>",
  "<code>compare BONK and WIF</code>",
].join("\n• ");

export interface HelpOptions {
  /** True when the question-answering agent is switched on (an Anthropic key is set). */
  questions?: boolean;
  /** True when wallets and the portfolio are switched on. */
  wallet?: boolean;
  /** True when trades can be approved (the server has a public address for the approval page). */
  trading?: boolean;
}

const TRADE_EXAMPLES = ["<code>buy $5 of BONK</code>", "<code>buy $5 of WIF</code>", "<code>sell half my BONK</code>", "<code>sell all my WIF</code>"].join("\n• ");

export function helpMessage(options: HelpOptions = {}): OutMessage {
  const questions = options.questions
    ? `<b>Ask anything about crypto</b>\nAsk in your own words and I'll look up live Coingecko data to answer:\n• ${QUESTION_EXAMPLES}\n\n`
    : "";
  const walletCommands = options.wallet ? "/wallet  connect or view your wallet\n/portfolio  what your wallet holds\n/buy, /sell  prepare a trade\n" : "";
  const walletSection = !options.wallet
    ? "Buying, selling and your portfolio arrive in the next phase.\n\n"
    : "<b>Your wallet</b>\n" +
      "Send /wallet to connect Phantom or Solflare (or <code>/wallet &lt;address&gt;</code> to just watch one), then /portfolio to see what it holds.\n\n" +
      (options.trading
        ? `<b>Buy and sell</b>\n• ${TRADE_EXAMPLES}\n` +
          "I check the token, show you a live Jupiter quote with every cost, and give you an approve button. " +
          "The trade only happens if you approve it in your own wallet app. I never hold your keys.\n\n"
        : "");
  return {
    text:
      "<b>How to use Gecko Guard</b>\n\n" +
      `Send a token name, ticker or contract address:\n• ${EXAMPLES}\n\n` +
      questions +
      "<b>What the colours mean</b>\n" +
      "🟢 Looks okay: no major warning signs in the data I checked\n" +
      "🟡 Be careful: some warning signs, or I couldn't check enough\n" +
      "🔴 High risk: serious warning signs\n\n" +
      "<b>What I check</b>\n" +
      "How much money is available to trade it, how many people hold it, whether a few wallets own most of it, " +
      "how long it has been trading, whether its creator can create more or freeze yours, recent buying and " +
      "selling, and whether Coingecko lists it.\n\n" +
      walletSection +
      `<b>Commands</b>\n/check &lt;token&gt;  check a token\n${walletCommands}/link &lt;code&gt;  connect your Alexa\n/unlink  disconnect Alexa\n/help  this message\n\n` +
      "<b>Alexa</b>\n" +
      "Say “Alexa, ask Gecko Guard to link my Telegram”, then send me the code Alexa reads out. " +
      "After that, the full report for anything you ask Alexa lands here.\n\n" +
      "A green rating is not a promise. Any token can lose value.",
  };
}

export function askForTokenMessage(): OutMessage {
  return { text: `Which token? Send a name, ticker or contract address, for example:\n• ${EXAMPLES}` };
}

// ------------------------------------------------------------ agent replies

/** What the bot needs from an agent answer. Structural, so this file does not depend on the agent. */
export interface AgentReply {
  text: string;
  /** Tools that returned data for this answer. Any of them means Coingecko data is in the text. */
  toolsUsed: readonly string[];
  /** Tokens the risk engine assessed for this answer. */
  checked: ReadonlyArray<{ assessed: { facts: Pick<TokenFacts, "mint" | "name" | "symbol"> } }>;
}

const AGENT_TEXT_LIMIT = 3_500;
const MAX_REPORT_BUTTONS = 4;

/** The model is told to write plain text. If markdown slips through, show it cleanly instead of as stray symbols. */
function agentTextToHtml(text: string): string {
  return esc(truncate(text.trim(), AGENT_TEXT_LIMIT))
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[ \t]*[-*][ \t]+/gm, "• ")
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

/**
 * An agent answer as a Telegram message: the text, the Coingecko attribution
 * when tools supplied data (plus the rating note when a verdict is involved),
 * and a button to the full verdict card for each token that was checked.
 */
/** The agent tool that lists what is trending (TOOL_NAMES.trending in src/agent/tools.ts). */
export const TRENDING_TOOL = "trending_solana";

export function agentReplyMessage(reply: AgentReply): OutMessage {
  const lines = [agentTextToHtml(reply.text)];
  if (reply.toolsUsed.length > 0) lines.push("", reply.checked.length > 0 ? DATA_FOOTER : ATTRIBUTION_HTML);

  const keyboard = new InlineKeyboard();
  let buttons = 0;
  for (const { assessed } of reply.checked.slice(0, MAX_REPORT_BUTTONS)) {
    const data = callbackData.check(assessed.facts.mint);
    if (!data) continue;
    keyboard.text(`Full report: ${truncate(assessed.facts.symbol ?? assessed.facts.name ?? "token", 20)}`, data).row();
    buttons++;
  }
  const banner = reply.toolsUsed.includes(TRENDING_TOOL) ? ({ banner: "trending" } as const) : {};
  return buttons > 0 ? { text: lines.join("\n"), keyboard, ...banner } : { text: lines.join("\n"), ...banner };
}

export function agentBusyMessage(retryAfterMs: number): OutMessage {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
  return {
    text:
      `You've asked a lot of questions in the last hour, so I need a short break (about ${minutes} ${minutes === 1 ? "minute" : "minutes"}).\n\n` +
      "Token checks still work: send a name, ticker or contract address, or use /check.",
  };
}

export function agentErrorMessage(kind: "timeout" | "aborted" | "api"): OutMessage {
  return {
    text:
      kind === "timeout"
        ? "That took longer than it should have, so I stopped. Please try again, or ask about one token at a time."
        : "I couldn't answer that just now. Please try again in a moment. Token checks still work: send a name or use /check.",
  };
}

/** A question asked by voice that was answered here because it took too long to say aloud. */
export function alexaAnswerMessage(question: string, reply: AgentReply): OutMessage {
  const message = agentReplyMessage(reply);
  return { ...message, text: `${fromAlexaHeader(`“${truncate(question.trim(), 200)}”`)}\n\n${message.text}` };
}

export function alexaAnswerFailedMessage(question: string): OutMessage {
  return {
    text: `${fromAlexaHeader(`“${truncate(question.trim(), 200)}”`)}\n\nI couldn't finish answering that. Please ask again, here or through Alexa.`,
  };
}

export function unknownIntentMessage(): OutMessage {
  return {
    text: `I'm not sure what you mean. I can check Solana tokens for you. Try:\n• ${EXAMPLES}`,
  };
}

export function notFoundMessage(query: string, otherChainCount: number): OutMessage {
  const elsewhere =
    otherChainCount > 0
      ? `\n\nCoingecko lists ${formatCount(otherChainCount)} ${otherChainCount === 1 ? "coin" : "coins"} with that ticker on other blockchains, but I only cover Solana.`
      : "";
  return {
    text:
      `I couldn't find a Solana token called "${esc(query)}".${elsewhere}\n\n` +
      "Check the spelling, or paste the token's contract address if you have it.\n\n" +
      ATTRIBUTION_HTML,
  };
}

export function comingSoonMessage(intent: Intent): OutMessage {
  const what =
    intent.type === "portfolio"
      ? "Showing your portfolio"
      : intent.type === "sell"
        ? "Selling"
        : intent.type === "buy"
          ? "Buying"
          : "Comparing tokens side by side";
  const lines = [`${what} arrives in the next phase. Nothing was bought or sold.`];
  const keyboard = new InlineKeyboard();
  let buttons = 0;
  for (const token of [intent.token, intent.otherToken]) {
    if (!token) continue;
    const data = callbackData.query(token.toLowerCase());
    if (!data) continue;
    keyboard.text(`Check ${truncate(token, 24)}`, data).row();
    buttons++;
  }
  if (buttons > 0) lines.push("For now I can check how risky a token looks:");
  return buttons > 0 ? { text: lines.join("\n\n"), keyboard } : { text: lines.join("\n\n") };
}

export const BUY_COMING_SOON = "Buying is coming soon. For now I only check tokens. Nothing was bought.";

// ------------------------------------------------------------ verdict card

function triText(state: TriState): string {
  return state === "yes" ? "Yes ⚠️" : state === "no" ? "No ✅" : "Unknown";
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

function priceLine(facts: TokenFacts): string {
  if (facts.priceUsd === null) return "💵 Price: unknown";
  const change = facts.priceChange24hPct === null ? "24h change unknown" : `${formatChangePct(facts.priceChange24hPct)} in 24h`;
  return `💵 Price: ${formatUsd(facts.priceUsd)} (${change})`;
}

function ageLine(facts: TokenFacts): string {
  const since = facts.oldestPoolCreatedAt ?? facts.launchpad?.completedAt ?? null;
  if (since === null) return "🕒 Age: unknown";
  return `🕒 Age: at least ${formatAge(since, new Date(facts.fetchedAt))} (oldest trading pool I can see)`;
}

function top10Line(facts: TokenFacts): string {
  if (facts.top10HolderPct === null) return "🐳 Top 10 wallets hold: unknown";
  const scope =
    facts.top10Source !== "top_holders_ex_lp"
      ? " (incl. exchange and pool wallets)"
      : facts.nonCirculatingHolders
        ? " (trading pools and wallets Coingecko lists as not in circulation excluded)"
        : " (trading pools excluded)";
  return `🐳 Top 10 wallets hold: ${formatSharePct(facts.top10HolderPct)}${scope}`;
}

function listingLine(facts: TokenFacts): string {
  if (facts.coingeckoListed === null) return "🦎 Listed on Coingecko: unknown";
  if (!facts.coingeckoListed) return "🦎 Listed on Coingecko: No";
  const rank = facts.marketCapRank === null ? "" : ` (rank #${formatCount(facts.marketCapRank)})`;
  return `🦎 Listed on Coingecko: Yes ✅${rank}`;
}

export interface CardContext {
  /** Normalized name/ticker the user typed; null when they sent an address. */
  query: string | null;
  alternativesCount: number;
  otherChainCount: number;
  notes: string[];
  /** True when trades are switched on: the Buy button then asks how much instead of saying "coming soon". */
  trading?: boolean;
}

export function verdictCard(check: TokenCheck, context: CardContext): OutMessage {
  const { facts, report, explanation } = check;
  const v = VERDICT[report.verdict];
  const lines: string[] = [
    `${v.emoji} <b>${esc(tokenLabel(facts))}</b> · ${v.label}`,
    `<i>${esc(report.headline)}</i>`,
    "",
    esc(explanation.text),
    "",
    priceLine(facts),
    `💧 Liquidity (money available to trade): ${formatUsd(facts.liquidityUsd)}`,
    holdersLine(facts),
    top10Line(facts),
    ageLine(facts),
    `🖨 Creator can make new tokens: ${triText(facts.mintAuthority)}`,
    `🧊 Creator can freeze your tokens: ${triText(facts.freezeAuthority)}`,
    listingLine(facts),
  ];

  if (context.query && context.alternativesCount > 0) {
    const n = context.alternativesCount;
    lines.push(
      "",
      `⚠️ ${formatCount(n)} other Solana ${n === 1 ? "token also uses" : "tokens also use"} the name "${esc(context.query)}". ` +
        "I picked the most established one. Make sure the contract address below is the one you mean.",
    );
  }
  if (context.query && context.otherChainCount > 0) {
    const n = context.otherChainCount;
    lines.push(
      "",
      `ℹ️ Coingecko also lists ${formatCount(n)} ${n === 1 ? "coin" : "coins"} with this ticker on other blockchains. I only cover Solana.`,
    );
  }
  for (const note of [...context.notes, ...facts.dataGaps]) lines.push("", `ℹ️ ${esc(note)}`);

  lines.push("", "Contract address:", `<code>${esc(facts.mint)}</code>`, "", DATA_FOOTER);

  const keyboard = new InlineKeyboard();
  const more = callbackData.more(facts.mint);
  if (more) keyboard.text("Explain more", more).row();
  if (context.query && context.alternativesCount > 0) {
    const alt = callbackData.alternatives(context.query);
    if (alt) keyboard.text("Show other tokens with this name", alt).row();
  }
  const buy = callbackData.buy(facts.mint);
  if (buy) keyboard.text(context.trading ? "Buy" : "Buy (coming soon)", buy);

  return { text: lines.join("\n"), keyboard, banner: report.verdict };
}

// ------------------------------------------------------- alternatives list

function candidateFlags(candidate: Candidate): string[] {
  return candidate.risk.reasons
    .filter((r) => r.level === "critical" || r.level === "danger")
    .slice(0, 2)
    .map((r) => r.short);
}

/** Holder count, with the week's change when the holder chart gave one (Analyst plan). */
function holdersLine(facts: TokenFacts): string {
  const week = facts.holderTrend?.change7dPct ?? null;
  return `👥 Holders: ${formatCount(facts.holderCount)}${week === null ? "" : ` (${formatChangePct(week)} in 7 days)`}`;
}

function candidateBlock(index: number, candidate: Candidate): string {
  const { facts } = candidate;
  const listed = facts.coingeckoListed ? "✅ listed on Coingecko" : "not listed on Coingecko";
  const stats = [`💧 ${formatUsd(facts.liquidityUsd)} to trade`];
  if (facts.holderCount !== null) stats.push(`👥 ${formatCount(facts.holderCount)} holders`);
  const lines = [`<b>${index}. ${esc(tokenLabel(facts))}</b> · ${listed}`, stats.join(" · ")];
  const flags = candidateFlags(candidate);
  if (flags.length > 0) lines.push(`🚩 ${esc(flags.join("; "))}`);
  lines.push(`<code>${esc(facts.mint)}</code>`);
  return lines.join("\n");
}

export const MAX_CANDIDATES_SHOWN = 8;

export function alternativesMessage(query: string, candidates: Candidate[], otherChainCount: number): OutMessage {
  const shown = candidates.slice(0, MAX_CANDIDATES_SHOWN);
  const hidden = candidates.length - shown.length;
  const lines: string[] = [
    `<b>Solana tokens called "${esc(query)}"</b>`,
    "Most established first. Anyone can create a token with any name, so the contract address is what tells them apart.",
    "",
    shown.map((c, i) => candidateBlock(i + 1, c)).join("\n\n"),
  ];
  if (hidden > 0) {
    lines.push(
      "",
      `…and ${formatCount(hidden)} more ${hidden === 1 ? "token" : "tokens"} with this name that ranked lower (less trading money, fewer holders or less activity). ` +
        "If someone sent you a different address, paste it here and I'll check it.",
    );
  }
  if (otherChainCount > 0) {
    lines.push(
      "",
      `ℹ️ Coingecko also lists ${formatCount(otherChainCount)} ${otherChainCount === 1 ? "coin" : "coins"} with this ticker on other blockchains. I only cover Solana.`,
    );
  }
  lines.push("", "Tap one for a full check.", "", "The order is Gecko Guard's own ranking.", DATA_FOOTER);

  const keyboard = new InlineKeyboard();
  shown.forEach((c, i) => {
    const data = callbackData.check(c.facts.mint);
    if (data) keyboard.text(`${i + 1}. ${truncate(c.facts.name ?? c.facts.symbol ?? "Token", 20)} · ${shortAddress(c.facts.mint)}`, data).row();
  });
  return { text: lines.join("\n"), keyboard };
}

// ------------------------------------------------------------ explain more

const GROUPS: Array<{ title: string; levels: ReasonLevel[] }> = [
  { title: "🚩 Warning signs", levels: ["critical", "danger"] },
  { title: "⚠️ Be careful", levels: ["caution"] },
  { title: "❓ Could not check", levels: ["unknown"] },
  { title: "✅ Good signs", levels: ["good"] },
  { title: "ℹ️ Also worth knowing", levels: ["info"] },
];

function reasonLine(r: RiskReason): string {
  return `• ${esc(r.text)} <i>[${esc(r.field)}]</i>`;
}

/** Every check with its source field. Split into chunks that fit a Telegram message. */
export function detailsMessages(check: Pick<TokenCheck, "facts" | "report">): string[] {
  const { facts, report } = check;
  const v = VERDICT[report.verdict];
  const blocks: string[] = [
    `${v.emoji} <b>${esc(tokenLabel(facts))}</b> · full check\n` +
      `Gecko Guard risk score: ${report.score} out of 100 (higher means riskier).\n` +
      "<i>The text in [brackets] is the Coingecko API field each line is based on.</i>",
  ];
  for (const group of GROUPS) {
    const items = report.reasons.filter((r) => group.levels.includes(r.level));
    if (items.length === 0) continue;
    blocks.push(`<b>${group.title}</b>\n${items.map(reasonLine).join("\n")}`);
  }
  if (facts.description) {
    blocks.push(`<b>About this token (from Coingecko)</b>\n${esc(truncate(facts.description, 500))}`);
  }
  if (facts.dataGaps.length > 0) {
    blocks.push(`<b>Data I couldn't load</b>\n${facts.dataGaps.map((g) => `• ${esc(g)}`).join("\n")}`);
  }
  blocks.push(`Contract address:\n<code>${esc(facts.mint)}</code>`);
  blocks.push(DATA_FOOTER);
  return chunkBlocks(blocks, 3800);
}

/** Joins blocks with blank lines into as few messages as possible, never splitting a block's HTML tags. */
export function chunkBlocks(blocks: string[], limit: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const block of blocks.flatMap((b) => splitBlock(b, limit))) {
    if (current !== "" && current.length + 2 + block.length > limit) {
      chunks.push(current);
      current = block;
    } else {
      current = current === "" ? block : `${current}\n\n${block}`;
    }
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

/** A single oversized block is split on line boundaries (each line is self-contained HTML). */
function splitBlock(block: string, limit: number): string[] {
  if (block.length <= limit) return [block];
  const parts: string[] = [];
  let current = "";
  for (const line of block.split("\n")) {
    const piece = line.length > limit ? `${esc(line.replace(/<[^>]*>/g, "").slice(0, limit - 1))}…` : line;
    if (current !== "" && current.length + 1 + piece.length > limit) {
      parts.push(current);
      current = piece;
    } else {
      current = current === "" ? piece : `${current}\n${piece}`;
    }
  }
  if (current !== "") parts.push(current);
  return parts;
}

// ------------------------------------------------------------------- Alexa

const ALEXA_LINK_PHRASE = "“Alexa, ask Gecko Guard to link my Telegram”";

/** First line of anything that arrives because of a voice request, so it never looks unprompted. */
export function fromAlexaHeader(what: string): string {
  return `🎙 <i>You asked Alexa ${esc(what)}</i>`;
}

export function linkUsageMessage(codeMinutes: number): OutMessage {
  return {
    text:
      "<b>Connect Alexa to this chat</b>\n\n" +
      `1. Say ${ALEXA_LINK_PHRASE}.\n` +
      "2. Alexa reads out a 6-digit code.\n" +
      "3. Send it to me like this: <code>/link 123456</code>\n\n" +
      `The code works once and lasts ${codeMinutes} minutes.`,
  };
}

export function linkedMessage(): OutMessage {
  return {
    banner: "linked",
    text:
      "✅ <b>Alexa is linked to this chat.</b>\n\n" +
      "When you ask Alexa about a token, the full report arrives here. " +
      "When you ask Alexa to buy or sell, the request comes here for you to approve.\n\n" +
      "Alexa can never move your money. If this wasn't you, send /unlink.",
  };
}

export function linkFailedMessage(reason: "invalid" | "expired" | "rate_limited"): OutMessage {
  if (reason === "rate_limited") {
    return { text: "Too many wrong codes from this chat. Please wait an hour and try again." };
  }
  const why = reason === "expired" ? "That code has expired." : "That code isn't valid.";
  return { text: `${why} Say ${ALEXA_LINK_PHRASE} for a new one. Each code works once.` };
}

export function linkPrivateOnlyMessage(): OutMessage {
  return { text: "Please link Alexa from a private chat with me, not from a group." };
}

export function linkUnavailableMessage(): OutMessage {
  return { text: "Alexa linking isn't switched on for this bot." };
}

export function unlinkedMessage(removed: number): OutMessage {
  return {
    text:
      removed > 0
        ? "Alexa is no longer linked to this chat. Nothing more will be sent here from voice requests."
        : "No Alexa is linked to this chat.",
  };
}

/** A user-stated amount, written exactly (grouped, up to six decimals). */
function formatAmount(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

function tradeAmountText(trade: VoiceTrade): string {
  const n = formatAmount(trade.amount);
  const token = esc(trade.tokenDisplay);
  switch (trade.unit) {
    case "USD":
      return `$${n} of ${token}`;
    case "USDC":
      return `${n} USDC of ${token}`;
    case "SOL":
      return `${n} SOL of ${token}`;
    case "TOKEN":
      return `${n} ${token}`;
    case "PERCENT":
      return trade.amount === 100 ? `all of your ${token}` : trade.amount === 50 ? `half of your ${token}` : `${n}% of your ${token}`;
  }
}

/**
 * A trade the user asked Alexa for, on a bot where trades are switched off
 * (no trade desk). It is a note of the request and nothing more. With trades on,
 * the request becomes a full trade card instead (see walletMessages.ts).
 */
export function tradeProposalMessage(trade: VoiceTrade): OutMessage {
  const verb = trade.side === "buy" ? "Buy" : "Sell";
  const done = trade.side === "buy" ? "bought" : "sold";
  const keyboard = new InlineKeyboard();
  const data = callbackData.query(trade.tokenQuery.toLowerCase());
  if (data) keyboard.text(`Check ${truncate(trade.tokenDisplay, 24)} first`, data);
  const text =
    `${fromAlexaHeader(`to ${trade.side}`)}\n\n` +
    `<b>Trade request: ${verb} ${tradeAmountText(trade)}</b>\n\n` +
    `Nothing has been ${done}. Alexa only passes the request on and can't move your money.\n\n` +
    "Approving trades with a wallet isn't switched on for this bot, so this is only a note of what you asked for.";
  return data ? { text, keyboard, banner: "trade" } : { text, banner: "trade" };
}

/** A voice lookup that ran past Alexa's time limit and then failed. */
export function lateProblemMessage(tokenDisplay: string, err: unknown): OutMessage {
  return { text: `${fromAlexaHeader(`about ${tokenDisplay}`)}\n\n${esc(errorMessage(err))}` };
}

// ------------------------------------------------------------------ errors

/** Honest, non-technical error text. Never invents data to fill the gap. */
export function errorMessage(err: unknown): string {
  if (err instanceof TokenNotFoundError) {
    return (
      "I couldn't find any trading data for that address on Solana.\n\n" +
      "Check that you copied the whole address. If the token is brand new, or isn't on Solana, I can't rate it."
    );
  }
  if (err instanceof CoinGeckoError) {
    switch (err.kind) {
      case "auth":
      case "plan":
        return "I can't reach my data source right now because of a setup problem on my side (Coingecko API key). Nothing is wrong with your request.";
      case "rate_limit":
        return "I'm getting a lot of requests right now. Please try again in a minute.";
      case "timeout":
      case "network":
      case "server":
        return "My data source isn't answering right now. Please try again in a moment.";
      default:
        return "I couldn't get data for that. Please check the name or address and try again.";
    }
  }
  return "Something went wrong on my side. Please try again.";
}
