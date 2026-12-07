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
  /**
   * A trade the user asked for by voice and confirmed with a spoken yes. It goes
   * to the phone as a trade card to approve in the wallet app; nothing is
   * executed here. Resolves with what was sent, when the phone side knows.
   */
  sendTradeProposal(chatId: number, trade: VoiceTrade): Promise<TradeProposalOutcome | void>;
  /**
   * "What's in my wallet": sends the full portfolio to the phone and resolves
   * with the few numbers worth saying aloud. Absent when wallets are off.
   */
  sendPortfolio?(chatId: number): Promise<VoicePortfolio>;
  /** "Connect my wallet": sends the connect link to the phone. Resolves false when wallets cannot be connected on this server. */
  sendWalletConnect?(chatId: number): Promise<boolean>;
}

/** What reached the phone after a spoken yes. */
export type TradeProposalOutcome =
  /** A trade card with approval buttons. */
  | "card"
  /** No wallet that can trade is connected, so the connect link was sent instead. */
  | "needs_wallet"
  /** The trade was not prepared (a limit, no balance, no route); the reason was sent. */
  | "refused"
  /** Trading is not switched on for this bot; a note saying so was sent. */
  | "unavailable";

/** A portfolio in the few facts that fit a spoken answer. */
export type VoicePortfolio =
  | { kind: "ok"; totalUsd: number | null; count: number; top: Array<{ name: string; valueUsd: number | null; imageUrl?: string | null }> }
  | { kind: "empty" }
  | { kind: "no_wallet" }
  | { kind: "failed" };
