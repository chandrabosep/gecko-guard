import { InlineKeyboard } from "grammy";
import { formatChangePct, formatSignedUsd, formatUsd, shortAddress } from "../format.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import { solscanAccountUrl, solscanTxUrl } from "../solana/constants.js";
import { formatAmountNumber } from "../trade/amounts.js";
import { minutesLeft, quoteTimeText, refusalText, resultText, riskSummary, tradeRows, tradeTitle } from "../trade/describe.js";
import type { Refusal } from "../trade/service.js";
import type { TradeLimits, TradePlan, TradeResult } from "../trade/types.js";
import { hasNotablePnl, type Portfolio } from "../wallet/portfolio.js";
import type { WalletLink } from "../wallet/store.js";
import { callbackData } from "./callbacks.js";
import { ATTRIBUTION_HTML, esc, fromAlexaHeader, RATING_NOTE, type OutMessage } from "./messages.js";

/**
 * Texts and keyboards for the wallet, the portfolio and trades. Pure functions,
 * Telegram HTML, same rules as messages.ts.
 *
 * A button that opens a wallet app is a plain https link (Telegram accepts
 * nothing else). It never carries a transaction: only a one-time token for our
 * own page, where the wallet shows the trade and the user approves or not.
 */

export const JUPITER_URL = "https://jup.ag/";
export const TRADE_ATTRIBUTION_HTML = `${ATTRIBUTION_HTML} · Swaps: <a href="${JUPITER_URL}">Jupiter</a>`;
export const TRADE_FOOTER = `${TRADE_ATTRIBUTION_HTML}\n${RATING_NOTE}`;

/** Links that open one of our pages inside a wallet app. */
export interface WalletAppLinks {
  phantom: string;
  solflare: string;
}

// ------------------------------------------------------------------ wallet

export const WALLET_USAGE_HTML =
  "On a computer, or only want to look? Send <code>/wallet &lt;address&gt;</code> to watch any wallet. That shows its portfolio and cannot trade.";

export function walletConnectMessage(links: WalletAppLinks, minutes: number, intro?: string): OutMessage {
  const keyboard = new InlineKeyboard().url("Open in Phantom", links.phantom).row().url("Open in Solflare", links.solflare);
  return {
    text:
      (intro ? `${intro}\n\n` : "") +
      "👛 <b>Connect your wallet</b>\n\n" +
      "1. Tap a button below. It opens Gecko Guard's connect page inside your wallet app.\n" +
      "2. Approve the connection, then sign a short message. That proves the wallet is yours. It is not a transaction and costs nothing.\n\n" +
      "Gecko Guard never sees your keys and can't move your money. Every trade needs your own approval in the wallet app.\n\n" +
      `The link works once and expires in ${minutes} minutes.\n\n` +
      WALLET_USAGE_HTML,
    keyboard,
  };
}

/** The server has no public address, so it cannot serve the connect page. Watching an address still works. */
export function walletConnectUnavailableMessage(): OutMessage {
  return {
    text:
      "Connecting a wallet isn't switched on for this bot yet (its server has no public address set).\n\n" +
      "You can still watch a wallet: send <code>/wallet &lt;address&gt;</code> and then /portfolio. Watching can't trade.",
  };
}

export function walletPrivateOnlyMessage(): OutMessage {
  return { text: "Wallets, portfolios and trades only work in a private chat with me, not in a group." };
}

export function walletStatusMessage(link: WalletLink): OutMessage {
  const keyboard = new InlineKeyboard();
  const portfolio = callbackData.wallet("portfolio");
  const connect = callbackData.wallet("connect");
  const disconnect = callbackData.wallet("disconnect");
  if (portfolio) keyboard.text("Show portfolio", portfolio).row();
  if (connect) keyboard.text(link.mode === "signed" ? "Connect a different wallet" : "Connect it to trade", connect).row();
  if (disconnect) keyboard.text("Disconnect", disconnect);
  const how =
    link.mode === "signed"
      ? "Connected and verified: you signed a message with it. I can show its portfolio and prepare trades, and every trade still needs your approval in the wallet app."
      : "Watch-only: you gave me the address, so I can show its portfolio. I can't prepare trades for it until you connect it.";
  return {
    text: `👛 <b>Your wallet</b>\n<code>${esc(link.address)}</code>\n\n${how}\n\nI only store this address. I never have your keys.`,
    keyboard,
  };
}

export function walletConnectedMessage(link: WalletLink): OutMessage {
  return {
    text:
      "✅ <b>Wallet connected</b>\n" +
      `<code>${esc(link.address)}</code>\n\n` +
      "You proved it is yours by signing a message. I stored only the address.\n\n" +
      "Try:\n• /portfolio\n• <code>buy $1 of BONK</code>\n• <code>sell half my BONK</code>\n\n" +
      "Nothing is ever bought or sold until you approve it in your wallet app. To disconnect, send /wallet.",
  };
}

export function walletWatchingMessage(link: WalletLink): OutMessage {
  const keyboard = new InlineKeyboard();
  const portfolio = callbackData.wallet("portfolio");
  if (portfolio) keyboard.text("Show portfolio", portfolio);
  return {
    text:
      "👀 <b>Watching this wallet</b>\n" +
      `<code>${esc(link.address)}</code>\n\n` +
      "I can show its portfolio. I can't prepare trades for it, because nothing proves it is yours. To trade, send /wallet and connect it from your phone.",
    keyboard,
  };
}

export function walletBadAddressMessage(): OutMessage {
  return { text: "That doesn't look like a Solana wallet address. It should be 32 to 44 letters and digits, like the one your wallet shows under “Receive”." };
}

export function walletDisconnectedMessage(removed: boolean): OutMessage {
  return { text: removed ? "Your wallet is disconnected from this chat. I've forgotten the address." : "No wallet is connected to this chat." };
}

/** Asked for a portfolio or a trade without a wallet that allows it. */
export function needsWalletIntro(reason: "none" | "watch_only", what: "portfolio" | "trade"): string {
  if (what === "portfolio") return "To show your portfolio I need to know which wallet is yours.";
  return reason === "watch_only"
    ? "Your wallet is watch-only, so I can't prepare trades for it. Connect it first:"
    : "To buy or sell, connect your wallet first. Nothing was bought or sold.";
}

// --------------------------------------------------------------- portfolio

export const MAX_PORTFOLIO_ROWS = 15;

function badge(verdict: Portfolio["holdings"][number]["verdict"]): string {
  return verdict ? `${VERDICT_DISPLAY[verdict].emoji} ` : "";
}

export function portfolioMessage(portfolio: Portfolio, mode: WalletLink["mode"]): OutMessage {
  const shown = portfolio.holdings.slice(0, MAX_PORTFOLIO_ROWS);
  const lines: string[] = [
    `💼 <b>Your portfolio</b> · <a href="${solscanAccountUrl(portfolio.address)}">${esc(shortAddress(portfolio.address))}</a>${mode === "watch" ? " (watch-only)" : ""}`,
  ];
  if (portfolio.holdings.length === 0) {
    lines.push("", "This wallet holds no SOL and no tokens that I can see.");
  } else {
    lines.push(`Total value: <b>${portfolio.totalUsd === null ? "unknown" : formatUsd(portfolio.totalUsd)}</b>`);
    const pnl = portfolio.pnl ?? null;
    if (pnl && pnl.unrealizedUsd !== null) {
      lines.push(`${pnl.unrealizedUsd >= 0 ? "📈" : "📉"} On what you still hold: <b>${formatSignedUsd(pnl.unrealizedUsd)}</b> since you bought (${pnl.holdingsWithCost === 1 ? "1 token" : `${pnl.holdingsWithCost} tokens`} with a buy price)`);
    }
    if (pnl && pnl.realizedUsd !== null) lines.push(`💵 Already taken by selling: <b>${formatSignedUsd(pnl.realizedUsd)}</b>`);
    lines.push("");
    shown.forEach((h, i) => {
      const label = h.symbol ?? h.name ?? shortAddress(h.mint);
      const name = h.name && h.symbol && h.name.trim().toLowerCase() !== h.symbol.trim().toLowerCase() ? ` (${esc(h.name.trim().slice(0, 24).trim())})` : "";
      const amount = h.amount === null ? "" : ` · ${formatAmountNumber(h.amount)}`;
      const value = h.valueUsd === null ? "no price" : formatUsd(h.valueUsd);
      const change = h.change24hPct === null ? "" : ` (${formatChangePct(h.change24hPct)} 24h)`;
      lines.push(`${i + 1}. ${badge(h.verdict)}<b>${esc(label.trim().slice(0, 20))}</b>${name}${amount} · ${value}${change}`);
      if (hasNotablePnl(h)) {
        lines.push(`     bought at about ${formatUsd(h.avgBuyPriceUsd)} · ${formatSignedUsd(h.unrealizedPnlUsd)} since`);
      }
    });
    const hidden = portfolio.holdings.length - shown.length;
    if (hidden > 0) lines.push(`…and ${hidden} smaller ${hidden === 1 ? "holding" : "holdings"}.`);
    if (portfolio.unvalued > 0) {
      lines.push(
        "",
        `ℹ️ ${portfolio.unvalued} ${portfolio.unvalued === 1 ? "token has" : "tokens have"} no price in Coingecko's data and ${portfolio.unvalued === 1 ? "is" : "are"} left out of the total. Tokens nobody trades are often worthless or scams.`,
      );
    }
    if (portfolio.pnl) {
      lines.push("", "ℹ️ Buy prices and profit taken are Coingecko's reading of this wallet's swaps on Solana. Tokens that were sent or airdropped to it have no buy price.");
    }
    if (portfolio.badgesChecked > 0) {
      lines.push("", `🟢 🟡 🔴 Gecko Guard's quick risk rating, for your ${portfolio.badgesChecked === 1 ? "biggest token" : `${portfolio.badgesChecked} biggest tokens`}. Send a token's name for the full check.`);
    }
  }
  for (const note of portfolio.notes) lines.push("", `ℹ️ ${esc(note)}`);
  lines.push("", portfolio.badgesChecked > 0 ? `${ATTRIBUTION_HTML}\n${RATING_NOTE}` : ATTRIBUTION_HTML);

  const keyboard = new InlineKeyboard();
  let buttons = 0;
  for (const h of shown.filter((x) => !x.native && x.verdict !== null && x.verdict !== "green").slice(0, 3)) {
    const data = callbackData.check(h.mint);
    if (!data) continue;
    keyboard.text(`Check ${(h.symbol ?? h.name ?? "token").slice(0, 20)}`, data).row();
    buttons++;
  }
  return buttons > 0 ? { text: lines.join("\n"), keyboard, banner: "wallet" } : { text: lines.join("\n"), banner: "wallet" };
}

export function portfolioFailedMessage(): OutMessage {
  return { text: "I couldn't load that wallet's balances just now. Please try again in a moment." };
}

// ------------------------------------------------------------------ trades

export const QUICK_BUY_USD = [1, 5, 10] as const;

/** "Buy" under a verdict card: how much? */
export function buyAmountMessage(symbol: string, mint: string): OutMessage {
  const keyboard = new InlineKeyboard();
  for (const usd of QUICK_BUY_USD) {
    const data = callbackData.buyAmount(usd, mint);
    if (data) keyboard.text(`$${usd}`, data);
  }
  const name = esc(symbol.slice(0, 24));
  return {
    text:
      `How much <b>${name}</b> do you want to buy?\n\n` +
      `Pick an amount, or type your own: <code>buy $5 of ${name}</code>, <code>buy 0.05 SOL of ${name}</code>.\n\n` +
      "You'll see the full details and a live quote first. Nothing is bought until you approve it in your wallet app.",
    keyboard,
  };
}

export interface TradeCardOptions {
  /** Approval links. Null while a red-token warning has not been acknowledged, and when the server has no public address. */
  links: WalletAppLinks | null;
  now: number;
  /** The trade was asked for by voice. */
  fromAlexa?: boolean;
}

/**
 * The trade card: what is paid, what is expected back, the costs, the risk
 * verdict, and the approval buttons. For a red token the approval buttons are
 * replaced by a warning and an explicit "I understand" button.
 */
export function tradeCardMessage(plan: TradePlan, options: TradeCardOptions): OutMessage {
  const lines: string[] = [];
  if (options.fromAlexa) lines.push(fromAlexaHeader(`to ${plan.side}`), "");
  const name = plan.target.name && plan.target.name.toLowerCase() !== plan.target.symbol.toLowerCase() ? ` (${esc(plan.target.name.slice(0, 32))})` : "";
  lines.push(`🧾 <b>${esc(tradeTitle(plan))}</b>${name} · waiting for your approval`, "");

  for (const row of tradeRows(plan)) {
    lines.push(`${esc(row.label)}: <b>${esc(row.value)}</b>`);
    if (row.note) lines.push(`<i>${esc(row.note)}</i>`);
  }

  const risk = riskSummary(plan);
  const blocked = plan.riskAckRequired && !plan.riskAcked;
  lines.push("");
  if (risk) {
    if (plan.risk?.verdict === "red") {
      lines.push(`${risk.emoji} <b>HIGH RISK TOKEN.</b> ${esc(risk.headline)}`);
      for (const concern of risk.concerns) lines.push(`• ${esc(concern)}`);
      if (plan.side === "buy") {
        lines.push(
          blocked
            ? "\n⚠️ <b>You could lose everything you put into this token.</b> I'll only show the approve button if you tell me you understand that."
            : "\n⚠️ You said you understand the risk. You could lose everything you put into this token.",
        );
      }
    } else {
      lines.push(`${risk.emoji} Risk check: <b>${esc(risk.label)}</b>. ${esc(risk.headline)}`);
      for (const concern of risk.concerns.slice(0, 2)) lines.push(`• ${esc(concern)}`);
    }
  } else {
    lines.push("ℹ️ SOL is Solana's own coin. Gecko Guard's risk check is for tokens, so there is no rating here.");
  }

  lines.push("", "Contract address:", `<code>${esc(plan.target.mint)}</code>`, `Wallet: <code>${esc(shortAddress(plan.wallet))}</code>`);
  lines.push(
    "",
    `Quote from Jupiter at ${quoteTimeText(plan.quote.at)}. Prices move, so a fresh quote is fetched when you tap, and your wallet shows the final amounts before you approve.`,
    `The approval link works once and expires in ${minutesLeft(plan.expiresAt, options.now)} minutes. <b>Nothing happens until you approve in your wallet.</b>`,
    "",
    TRADE_FOOTER,
  );

  const keyboard = new InlineKeyboard();
  if (blocked) {
    const ack = callbackData.tradeAcknowledge(plan.id);
    if (ack) keyboard.text("⚠️ I understand the risk", ack).row();
  } else if (options.links) {
    keyboard.url("Approve in Phantom", options.links.phantom).row().url("Approve in Solflare", options.links.solflare).row();
  }
  const cancel = callbackData.tradeCancel(plan.id);
  if (cancel) keyboard.text("Cancel", cancel);
  return { text: lines.join("\n"), keyboard, banner: "trade" };
}

/** The card once it can no longer be approved. Same header, no buttons. */
export function tradeClosedCardMessage(plan: TradePlan, why: "cancelled" | "expired" | "sent"): OutMessage {
  const note =
    why === "cancelled"
      ? "❌ Cancelled. Nothing was bought or sold."
      : why === "expired"
        ? "⌛ This trade card has expired. Nothing was bought or sold. Send the request again if you still want it."
        : "📨 Approved in your wallet and sent. The result is below.";
  return { text: `🧾 <b>${esc(tradeTitle(plan))}</b>\n\n${note}`, banner: "trade" };
}

export function tradeRefusedMessage(refusal: Refusal, side: "buy" | "sell", limits: TradeLimits, fromAlexa = false): OutMessage {
  const header = fromAlexa ? `${fromAlexaHeader(`to ${side}`)}\n\n` : "";
  return { text: `${header}${esc(refusalText(refusal, side, limits))}` };
}

export function tradeResultMessage(plan: TradePlan, result: TradeResult): OutMessage {
  const text = resultText(plan, result);
  const icon = result.status === "success" ? "✅" : result.status === "failed" ? "❌" : "⏳";
  const lines = [`${icon} <b>${esc(text.headline)}</b>`, "", ...text.lines.map(esc)];
  if (result.walletModified) lines.push("", "<i>Your wallet added its own safety instructions to the transaction before signing. That is normal for some wallets.</i>");
  lines.push("", TRADE_ATTRIBUTION_HTML);
  if (!result.signature) return { text: lines.join("\n") };
  return { text: lines.join("\n"), keyboard: new InlineKeyboard().url("View on Solscan", solscanTxUrl(result.signature)) };
}

/** `/buy` or `/sell` with nothing after it. */
export function tradeUsageMessage(side: "buy" | "sell"): OutMessage {
  return {
    text:
      side === "buy"
        ? "Tell me how much of which token, for example:\n• <code>/buy $5 of BONK</code>\n• <code>/buy $5 of WIF</code>\n• <code>/buy 0.05 SOL of JUP</code>\n\nYou pay with SOL unless you add “with USDC”."
        : "Tell me how much of which token, for example:\n• <code>/sell half my BONK</code>\n• <code>/sell all my WIF</code>\n• <code>/sell $5 of JUP</code>\n\nYou receive SOL unless you add “for USDC”.",
  };
}

/** A trade was asked for on a server that cannot serve the approval page. */
export function tradingUnavailableMessage(): OutMessage {
  return {
    text:
      "Buying and selling aren't switched on for this bot yet: its server has no public address, so it can't show you an approval page. " +
      "Nothing was bought or sold.",
  };
}

export function tradeGoneMessage(): string {
  return "That trade card has expired or was already used. Send the request again if you still want it.";
}
