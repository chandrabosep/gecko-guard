import type { Candidate } from "../resolve/rank.js";
import type { TokenCheck } from "../service.js";
import type { TokenFacts } from "../types.js";
import type { VoiceTrade } from "./voice.js";

/**
 * What the skill can push to the user's phone. The skill only knows this
 * interface; the Telegram implementation lives in src/bot/notifier.ts.
 */

export interface PhoneReport {
  check: TokenCheck;
  /** Name or ticker the user said; null for an address. */
  query: string | null;
  /** Every Solana token using that name, most established first. */
  ranked: Candidate[];
  otherChainCount: number;
  notes: string[];
}

/** An agent answer on its way to the phone. Structural, so this file does not depend on the agent. */
export interface PhoneAnswer {
  text: string;
  toolsUsed: readonly string[];
  /** Tokens the answer checked. Only what a "Full report" button needs, so a remembered answer can be sent again. */
  checked: ReadonlyArray<{ assessed: { facts: Pick<TokenFacts, "mint" | "name" | "symbol"> } }>;
}

export interface PhoneNotifier {
  /** The full verdict card, followed by the ranked look-alike list when the name is shared. */
  sendReport(chatId: number, report: PhoneReport): Promise<void>;
  /** A lookup that finished after Alexa had already answered, and found nothing. */
  sendNotFound(chatId: number, query: string, otherChainCount: number): Promise<void>;
  /** A lookup that finished after Alexa had already answered, and failed. */
  sendProblem(chatId: number, tokenDisplay: string, err: unknown): Promise<void>;
  /**
   * The answer to a question asked by voice that could not be finished inside
   * Alexa's time limit. `answer` is null when it could not be finished at all.
   */
  sendAnswer(chatId: number, question: string, answer: PhoneAnswer | null): Promise<void>;
  /** A trade the user asked for by voice. It is only a request: nothing is executed. */
  sendTradeProposal(chatId: number, trade: VoiceTrade): Promise<void>;
}
