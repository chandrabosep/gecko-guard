import type { Api } from "grammy";
import type { PhoneAnswer, PhoneNotifier, PhoneReport } from "../alexa/phone.js";
import type { VoiceTrade } from "../alexa/voice.js";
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
 */
export function createTelegramNotifier(api: Pick<Api, "sendMessage">): PhoneNotifier {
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

    async sendTradeProposal(chatId: number, trade: VoiceTrade): Promise<void> {
      await send(chatId, tradeProposalMessage(trade));
    },
  };
}
