import type { Api } from "grammy";
import type { PhoneAnswer, PhoneNotifier, PhoneReport, TradeProposalOutcome } from "../alexa/phone.js";
import type { VoiceTrade } from "../alexa/voice.js";
import type { TradeRequest } from "../trade/types.js";
import type { TradeDesk } from "./desk.js";
import {
  alexaAnswerFailedMessage,
  alexaAnswerMessage,
  alternativesMessage,
  fromAlexaHeader,
  lateProblemMessage,
  notFoundMessage,
  tradeProposalMessage,
  verdictCard,
  type OutMessage,
} from "./messages.js";

/**
 * Pushes messages to a linked Telegram chat on behalf of the Alexa skill.
 * It reuses the bot's own cards, so a report asked for by voice is identical
 * to one asked for by text, with one line on top saying where it came from.
 *
 * With a trade desk, a trade confirmed by voice becomes the same trade card a
 * typed order gets, to approve in the wallet app. Voice never approves anything.
 */

/** A voice order in the trade desk's terms. The units line up one to one. */
export function tradeRequestFromVoice(trade: VoiceTrade): TradeRequest {
  return { side: trade.side, token: trade.tokenQuery, amount: trade.amount, unit: trade.unit };
}

export function createTelegramNotifier(api: Pick<Api, "sendMessage">, desk: TradeDesk | null = null): PhoneNotifier {
  const trading = desk?.tradingEnabled === true;
  const send = async (chatId: number, message: OutMessage): Promise<void> => {
    await api.sendMessage(chatId, message.text, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(message.keyboard ? { reply_markup: message.keyboard } : {}),
    });
  };
  const withHeader = (what: string, message: OutMessage): OutMessage => ({
    ...message,
    text: `${fromAlexaHeader(what)}\n\n${message.text}`,
  });

  return {
    async sendReport(chatId: number, report: PhoneReport): Promise<void> {
      const subject = report.query ?? report.check.facts.symbol ?? report.check.facts.name ?? "a token";
      const card = verdictCard(report.check, {
        query: report.query,
        alternativesCount: Math.max(0, report.ranked.length - 1),
        otherChainCount: report.otherChainCount,
        notes: report.notes,
        trading,
      });
      await send(chatId, withHeader(`about ${subject}`, card));
      if (report.query !== null && report.ranked.length > 1) {
        await send(chatId, alternativesMessage(report.query, report.ranked, report.otherChainCount));
      }
    },

    async sendNotFound(chatId: number, query: string, otherChainCount: number): Promise<void> {
      await send(chatId, withHeader(`about ${query}`, notFoundMessage(query, otherChainCount)));
    },

    async sendProblem(chatId: number, tokenDisplay: string, err: unknown): Promise<void> {
      await send(chatId, lateProblemMessage(tokenDisplay, err));
    },

    async sendAnswer(chatId: number, question: string, answer: PhoneAnswer | null): Promise<void> {
      await send(chatId, answer ? alexaAnswerMessage(question, answer) : alexaAnswerFailedMessage(question));
    },

    async sendTradeProposal(chatId: number, trade: VoiceTrade): Promise<TradeProposalOutcome | void> {
      if (desk) return desk.propose(chatId, tradeRequestFromVoice(trade), "alexa");
      await send(chatId, tradeProposalMessage(trade));
    },

    ...(desk
      ? {
          sendPortfolio: (chatId: number) => desk.voicePortfolio(chatId),
          sendWalletConnect: (chatId: number) => desk.sendConnect(chatId, `${fromAlexaHeader("to connect your wallet")}`),
        }
      : {}),
  };
}
