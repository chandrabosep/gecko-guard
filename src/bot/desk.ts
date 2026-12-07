import type { Api } from "grammy";
import { silentLogger, type Logger } from "../logger.js";
import { decodePublicKey } from "../solana/base58.js";
import type { TradeService } from "../trade/service.js";
import type { TradeOrigin, TradePlan, TradeRequest, TradeResult } from "../trade/types.js";
import type { WalletConnector } from "../wallet/connect.js";
import { browseLink, walletPageUrl } from "../wallet/links.js";
import type { Portfolio, PortfolioService } from "../wallet/portfolio.js";
import type { WalletLink, WalletStore } from "../wallet/store.js";
import { sendOptions } from "./banner.js";
import { fromAlexaHeader, type OutMessage } from "./messages.js";
import {
  needsWalletIntro,
  portfolioFailedMessage,
  portfolioMessage,
  tradeCardMessage,
  tradeClosedCardMessage,
  tradeRefusedMessage,
  tradeResultMessage,
  tradingUnavailableMessage,
  walletBadAddressMessage,
  walletConnectedMessage,
  walletConnectMessage,
  walletConnectUnavailableMessage,
  walletDisconnectedMessage,
  walletStatusMessage,
  walletWatchingMessage,
  type WalletAppLinks,
} from "./walletMessages.js";

/**
 * The one place where wallets, portfolios and trades turn into Telegram
 * messages. The bot's commands, the Alexa skill (through the notifier), the
 * agent's tools and the sign page's callbacks all come through here, so a
 * trade asked for by voice produces exactly the card a typed one does.
 *
 * It can prepare and show. It cannot sign or send a trade: that only happens
 * on the sign page, with the user's wallet.
 */

export type ProposeOutcome =
  /** A trade card with approval buttons is in the chat. */
  | "card"
  /** No wallet that can trade is connected; the connect message was sent instead. */
  | "needs_wallet"
  /** The trade was not prepared; the reason was sent. */
  | "refused"
  /** This server cannot serve the approval page (no public address). */
  | "unavailable";

/** What a voice front-end needs to say about a portfolio. The full list goes to the chat. */
export type PortfolioSummary =
  | { kind: "ok"; totalUsd: number | null; count: number; top: Array<{ name: string; valueUsd: number | null; imageUrl?: string | null }> }
  | { kind: "empty" }
  | { kind: "no_wallet" }
  | { kind: "failed" };

type TelegramApi = Pick<Api, "sendMessage" | "editMessageText">;

export interface TradeDeskDeps {
  wallets: WalletStore;
  portfolio: Pick<PortfolioService, "get">;
  /** Null when PUBLIC_BASE_URL is not set: there is nowhere to serve the connect and sign pages from. */
  connector: WalletConnector | null;
  trades: TradeService | null;
  /** Public address the banner pictures are served from (src/bot/banner.ts). */
  bannerBaseUrl?: string | undefined;
  logger?: Logger;
  now?: () => number;
}

const DEFAULT_LABEL = "this Telegram user";

function describe(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.replace(/bot\d+:[\w-]+/g, "bot<redacted>");
}

export function summarize(portfolio: Portfolio): PortfolioSummary {
  if (portfolio.holdings.length === 0) return { kind: "empty" };
  return {
    kind: "ok",
    totalUsd: portfolio.totalUsd,
    count: portfolio.totalHoldings,
    top: portfolio.holdings.slice(0, 3).map((h) => ({ name: h.symbol ?? h.name ?? "an unnamed token", valueUsd: h.valueUsd, imageUrl: h.imageUrl ?? null })),
  };
}

export class TradeDesk {
  private api: TelegramApi | null = null;
  private readonly logger: Logger;
  private readonly now: () => number;
  /** How each chat's owner is named in the message a wallet signs. Memory only. */
  private readonly labels = new Map<number, string>();

  constructor(private readonly deps: TradeDeskDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.now = deps.now ?? Date.now;
    deps.connector?.onLinked((link) => this.send(link.chatId, walletConnectedMessage(link)).then(() => undefined));
    deps.trades?.onResult((plan, result) => this.announceResult(plan, result));
  }

  /** Gives the desk the bot's API. Until then nothing can be sent. */
  attach(api: TelegramApi): void {
    this.api = api;
  }

  /** True when wallets can be connected and trades approved (the server has a public address). */
  get tradingEnabled(): boolean {
    return this.deps.connector !== null && this.deps.trades !== null;
  }

  get limits() {
    return this.deps.trades?.limits ?? null;
  }

  /** Remembers what to call the owner of a chat. */
  noteChat(chatId: number, label: string): void {
    if (this.labels.size > 5_000) this.labels.clear();
    this.labels.set(chatId, label);
  }

  wallet(chatId: number): Promise<WalletLink | null> {
    return this.deps.wallets.get(chatId);
  }

  // ------------------------------------------------------------------ wallet

  /** `/wallet`: the connected wallet, or how to connect one. */
  async showWallet(chatId: number): Promise<void> {
    const link = await this.deps.wallets.get(chatId);
    if (link) await this.send(chatId, walletStatusMessage(link));
    else await this.sendConnect(chatId);
  }

  /** `/wallet <address>`: watch an address. Portfolio only. */
  async watch(chatId: number, address: string): Promise<void> {
    const text = address.trim();
    if (!decodePublicKey(text)) {
      await this.send(chatId, walletBadAddressMessage());
      return;
    }
    const existing = await this.deps.wallets.get(chatId);
    // Typing the address of the wallet that is already verified must not downgrade it.
    if (existing?.address === text && existing.mode === "signed") {
      await this.send(chatId, walletStatusMessage(existing));
      return;
    }
    const link: WalletLink = { chatId, address: text, mode: "watch", linkedAt: new Date(this.now()).toISOString() };
    await this.deps.wallets.set(link);
    this.logger.info("wallet: watching an address");
    await this.send(chatId, walletWatchingMessage(link));
  }

  /** Sends the one-time connect link. Resolves false when this server cannot serve the connect page. */
  async sendConnect(chatId: number, intro?: string): Promise<boolean> {
    const connector = this.deps.connector;
    if (!connector) {
      await this.send(chatId, walletConnectUnavailableMessage());
      return false;
    }
    const started = connector.start(chatId, this.labels.get(chatId) ?? DEFAULT_LABEL);
    await this.send(chatId, walletConnectMessage(this.linksFor(started.url, connector.publicBaseUrl), Math.round(connector.ttlMs / 60_000), intro));
    return true;
  }

  async disconnect(chatId: number): Promise<void> {
    const removed = await this.deps.wallets.remove(chatId);
    if (removed) this.logger.info("wallet: disconnected");
    await this.send(chatId, walletDisconnectedMessage(removed));
  }

  // --------------------------------------------------------------- portfolio

  /** `/portfolio`: the full list in the chat. Returns the short version for a voice reply. */
  async showPortfolio(chatId: number, options: { fromAlexa?: boolean } = {}): Promise<PortfolioSummary> {
    const link = await this.deps.wallets.get(chatId);
    if (!link) {
      const intro = (options.fromAlexa ? `${fromAlexaHeader("about your portfolio")}\n\n` : "") + needsWalletIntro("none", "portfolio");
      await this.sendConnect(chatId, intro);
      return { kind: "no_wallet" };
    }
    let portfolio: Portfolio;
    try {
      portfolio = await this.deps.portfolio.get(link.address);
    } catch (err) {
      this.logger.error("portfolio failed", { error: describe(err) });
      await this.send(chatId, portfolioFailedMessage());
      return { kind: "failed" };
    }
    const message = portfolioMessage(portfolio, link.mode);
    await this.send(chatId, options.fromAlexa ? { ...message, text: `${fromAlexaHeader("about your portfolio")}\n\n${message.text}` } : message);
    return summarize(portfolio);
  }

  /**
   * The voice path: a quick summary to speak (no risk badges, they take too
   * long), while the full list with badges is put together and sent to the chat
   * in the background.
   */
  async voicePortfolio(chatId: number): Promise<PortfolioSummary> {
    const link = await this.deps.wallets.get(chatId);
    if (!link) {
      void this.showPortfolio(chatId, { fromAlexa: true }).catch((err: unknown) => this.logger.error("portfolio: connect prompt failed", { error: describe(err) }));
      return { kind: "no_wallet" };
    }
    let quick: Portfolio;
    try {
      quick = await this.deps.portfolio.get(link.address, { badges: false });
    } catch (err) {
      this.logger.error("portfolio failed", { error: describe(err) });
      return { kind: "failed" };
    }
    void this.showPortfolio(chatId, { fromAlexa: true }).catch((err: unknown) => this.logger.error("portfolio: could not send to Telegram", { error: describe(err) }));
    return summarize(quick);
  }

  /** The address of the chat's wallet, for the agent's trade-history tool. Null when no wallet is connected. */
  async walletAddress(chatId: number): Promise<string | null> {
    return (await this.deps.wallets.get(chatId))?.address ?? null;
  }

  /** The portfolio as data, for the agent's tool. Null when no wallet is connected. Sends nothing. */
  async portfolioData(chatId: number): Promise<{ portfolio: Portfolio; mode: WalletLink["mode"] } | null> {
    const link = await this.deps.wallets.get(chatId);
    if (!link) return null;
    return { portfolio: await this.deps.portfolio.get(link.address), mode: link.mode };
  }

  // ------------------------------------------------------------------ trades

  /**
   * Prepares a trade and puts the outcome in the chat: the trade card with its
   * approval buttons, the connect message, or the reason it was refused.
   * This is as far as any front-end can go. Nothing is signed or sent here.
   */
  async propose(chatId: number, request: TradeRequest, origin: TradeOrigin = "telegram"): Promise<ProposeOutcome> {
    const { trades, connector } = this.deps;
    const fromAlexa = origin === "alexa";
    if (!trades || !connector) {
      await this.send(chatId, tradingUnavailableMessage());
      return "unavailable";
    }
    const outcome = await trades.prepare(chatId, request, origin);
    switch (outcome.kind) {
      case "needs_wallet": {
        const intro = (fromAlexa ? `${fromAlexaHeader(`to ${request.side}`)}\n\n` : "") + needsWalletIntro(outcome.reason, "trade");
        await this.sendConnect(chatId, intro);
        return "needs_wallet";
      }
      case "refused":
        await this.send(chatId, tradeRefusedMessage(outcome.refusal, request.side, trades.limits, fromAlexa));
        return "refused";
      case "card": {
        const { plan } = outcome;
        plan.cardMessageId = await this.send(chatId, this.card(plan));
        return "card";
      }
    }
  }

  /** "I understand the risk" on a red-token card: the approval buttons appear. Resolves false when the card is no longer live. */
  async acknowledgeRisk(chatId: number, tradeId: string, messageId?: number): Promise<boolean> {
    const plan = this.deps.trades?.acknowledgeRisk(chatId, tradeId) ?? null;
    if (!plan) return false;
    this.logger.info("trade: high-risk warning acknowledged");
    await this.edit(chatId, messageId ?? plan.cardMessageId, this.card(plan));
    return true;
  }

  /** "Cancel" on a card. Resolves false when there was nothing left to cancel. */
  async cancel(chatId: number, tradeId: string, messageId?: number): Promise<boolean> {
    const plan = this.deps.trades?.cancel(chatId, tradeId) ?? null;
    if (!plan) return false;
    await this.edit(chatId, messageId ?? plan.cardMessageId, tradeClosedCardMessage(plan, "cancelled"));
    return true;
  }

  /** The trade was cancelled from the sign page. */
  async cardCancelled(plan: TradePlan): Promise<void> {
    await this.edit(plan.chatId, plan.cardMessageId, tradeClosedCardMessage(plan, "cancelled"));
  }

  private card(plan: TradePlan): OutMessage {
    const connector = this.deps.connector;
    const links = connector ? this.linksFor(walletPageUrl(connector.publicBaseUrl, "sign", plan.token), connector.publicBaseUrl) : null;
    return tradeCardMessage(plan, { links, now: this.now(), fromAlexa: plan.origin === "alexa" });
  }

  private async announceResult(plan: TradePlan, result: TradeResult): Promise<void> {
    await this.edit(plan.chatId, plan.cardMessageId, tradeClosedCardMessage(plan, "sent"));
    await this.send(plan.chatId, tradeResultMessage(plan, result));
  }

  // ---------------------------------------------------------------- plumbing

  private linksFor(pageUrl: string, publicBaseUrl: string): WalletAppLinks {
    return { phantom: browseLink("phantom", pageUrl, publicBaseUrl), solflare: browseLink("solflare", pageUrl, publicBaseUrl) };
  }

  /** Sends a message and resolves with its id. */
  private async send(chatId: number, message: OutMessage): Promise<number> {
    if (!this.api) throw new Error("the trade desk is not attached to a bot yet");
    const sent = await this.api.sendMessage(chatId, message.text, sendOptions(message, this.deps.bannerBaseUrl));
    return sent.message_id;
  }

  /** Rewrites a message in place. A message that cannot be edited any more is not worth failing over. */
  private async edit(chatId: number, messageId: number | null | undefined, message: OutMessage): Promise<void> {
    if (!this.api || messageId === null || messageId === undefined) return;
    try {
      await this.api.editMessageText(chatId, messageId, message.text, sendOptions(message, this.deps.bannerBaseUrl));
    } catch (err) {
      this.logger.debug("could not edit a trade card", { error: describe(err) });
    }
  }
}
