import { PairingCodes, type IssueResult, type PairingOptions } from "./pairing.js";
import type { LinkStore } from "./store.js";

export { normalizePairingCode, PAIRING_CODE_LENGTH, PairingCodes, randomPairingCode, type IssueResult, type PairingOptions, type RedeemResult } from "./pairing.js";
export { JsonFileLinkStore, LINKS_FILE_NAME, MemoryLinkStore, type AccountLink, type LinkStore } from "./store.js";

export type LinkOutcome = { ok: true } | { ok: false; reason: "invalid" | "expired" | "rate_limited" };

/** Called after an Alexa account has been linked to a Telegram chat. */
export type LinkedListener = (link: { alexaUserId: string; chatId: number }) => void | Promise<void>;

/**
 * Links an Alexa account to a Telegram chat with a pairing code.
 * The skill calls `issueCode`, `liveCode` and `chatFor`; the bot calls `redeemCode` and `unlinkChat`.
 */
export class AccountLinker {
  readonly codes: PairingCodes;
  private readonly linkedListeners: LinkedListener[] = [];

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

  /** The code this Alexa account was given and can still use, or null when it has none (never asked, used, or expired). */
  liveCode(alexaUserId: string): { code: string; expiresAt: number } | null {
    return this.codes.liveFor(alexaUserId);
  }

  /** Registers something to run each time a link is made. A listener that fails never fails the link. */
  onLinked(listener: LinkedListener): void {
    this.linkedListeners.push(listener);
  }

  /** `/link 123456` from a Telegram chat. */
  async redeemCode(code: string, chatId: number): Promise<LinkOutcome> {
    const redeemed = this.codes.redeem(code, chatId);
    if (!redeemed.ok) return redeemed;
    await this.store.link({ alexaUserId: redeemed.alexaUserId, chatId, linkedAt: new Date(this.now()).toISOString() });
    for (const listener of this.linkedListeners) {
      // Not awaited: the bot answers "linked" straight away, whatever a listener goes on to do.
      void Promise.resolve()
        .then(() => listener({ alexaUserId: redeemed.alexaUserId, chatId }))
        .catch(() => undefined);
    }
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
