import { PairingCodes, type IssueResult, type PairingOptions } from "./pairing.js";
import type { LinkStore } from "./store.js";

export { normalizePairingCode, PAIRING_CODE_LENGTH, PairingCodes, randomPairingCode, type IssueResult, type PairingOptions, type RedeemResult } from "./pairing.js";
export { JsonFileLinkStore, LINKS_FILE_NAME, MemoryLinkStore, type AccountLink, type LinkStore } from "./store.js";

export type LinkOutcome = { ok: true } | { ok: false; reason: "invalid" | "expired" | "rate_limited" };

/**
 * Links an Alexa account to a Telegram chat with a pairing code.
 * The skill calls `issueCode` and `chatFor`; the bot calls `redeemCode` and `unlinkChat`.
 */
export class AccountLinker {
  readonly codes: PairingCodes;

  constructor(
    private readonly store: LinkStore,
    options: PairingOptions = {},
    private readonly now: () => number = options.now ?? Date.now,
  ) {
    this.codes = new PairingCodes(options);
  }

  get codeTtlMinutes(): number {
    return this.codes.ttlMinutes;
  }

  chatFor(alexaUserId: string): Promise<number | null> {
    return this.store.chatFor(alexaUserId);
  }

  issueCode(alexaUserId: string): IssueResult {
    return this.codes.issue(alexaUserId);
  }

  /** `/link 123456` from a Telegram chat. */
  async redeemCode(code: string, chatId: number): Promise<LinkOutcome> {
    const redeemed = this.codes.redeem(code, chatId);
    if (!redeemed.ok) return redeemed;
    await this.store.link({ alexaUserId: redeemed.alexaUserId, chatId, linkedAt: new Date(this.now()).toISOString() });
    return { ok: true };
  }

  /** `/unlink` from a Telegram chat. Returns how many Alexa accounts were disconnected. */
  unlinkChat(chatId: number): Promise<number> {
    return this.store.unlinkChat(chatId);
  }

  countForChat(chatId: number): Promise<number> {
    return this.store.countForChat(chatId);
  }
}
