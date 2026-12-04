import { randomInt } from "node:crypto";

/**
 * One-time pairing codes. Alexa speaks a code; the user types it into the
 * Telegram bot as `/link 123456`.
 *
 * - six digits from a CSPRNG
 * - valid for ten minutes, usable once
 * - an Alexa account has at most one live code, and can only ask for a few per window
 * - a Telegram chat gets only a few wrong guesses per hour, so the 10^6 space cannot be searched
 *
 * Codes live in memory only: after a restart the user simply asks for a new one.
 */

export const PAIRING_CODE_LENGTH = 6;

export interface PairingOptions {
  /** How long a code stays valid. */
  ttlMs?: number;
  /** Codes one Alexa account may request per `issueWindowMs`. */
  maxIssues?: number;
  issueWindowMs?: number;
  /** Wrong codes one Telegram chat may send per `redeemWindowMs`. */
  maxFailedRedeems?: number;
  redeemWindowMs?: number;
  now?: () => number;
  /** Returns a six-digit string. Replaced in tests. */
  generate?: () => string;
}

export type IssueResult =
  | { ok: true; code: string; expiresAt: number }
  | { ok: false; reason: "rate_limited"; retryAfterMs: number };

export type RedeemResult =
  | { ok: true; alexaUserId: string }
  | { ok: false; reason: "invalid" | "expired" | "rate_limited" };

interface LiveCode {
  alexaUserId: string;
  expiresAt: number;
}

export function randomPairingCode(): string {
  return String(randomInt(0, 10 ** PAIRING_CODE_LENGTH)).padStart(PAIRING_CODE_LENGTH, "0");
}

/** "123 456", "123-456" -> "123456"; anything that is not exactly six digits -> null. */
export function normalizePairingCode(input: string): string | null {
  const digits = input.replace(/[\s-]/g, "");
  return new RegExp(`^\\d{${PAIRING_CODE_LENGTH}}$`).test(digits) ? digits : null;
}

export class PairingCodes {
  private readonly ttlMs: number;
  private readonly maxIssues: number;
  private readonly issueWindowMs: number;
  private readonly maxFailedRedeems: number;
  private readonly redeemWindowMs: number;
  private readonly now: () => number;
  private readonly generate: () => string;

  private readonly codes = new Map<string, LiveCode>();
  private readonly issued = new Map<string, number[]>();
  private readonly failed = new Map<number, number[]>();

  constructor(options: PairingOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.maxIssues = options.maxIssues ?? 5;
    this.issueWindowMs = options.issueWindowMs ?? 10 * 60_000;
    this.maxFailedRedeems = options.maxFailedRedeems ?? 5;
    this.redeemWindowMs = options.redeemWindowMs ?? 60 * 60_000;
    this.now = options.now ?? Date.now;
    this.generate = options.generate ?? randomPairingCode;
  }

  get ttlMinutes(): number {
    return Math.round(this.ttlMs / 60_000);
  }

  /** New code for an Alexa account. Any earlier code for that account stops working. */
  issue(alexaUserId: string): IssueResult {
    const now = this.now();
    this.sweep(now);

    const recent = (this.issued.get(alexaUserId) ?? []).filter((t) => now - t < this.issueWindowMs);
    if (recent.length >= this.maxIssues) {
      this.issued.set(alexaUserId, recent);
      return { ok: false, reason: "rate_limited", retryAfterMs: (recent[0] ?? now) + this.issueWindowMs - now };
    }
    recent.push(now);
    this.issued.set(alexaUserId, recent);

    for (const [code, live] of this.codes) if (live.alexaUserId === alexaUserId) this.codes.delete(code);

    let code = this.generate();
    for (let attempt = 0; this.codes.has(code) && attempt < 20; attempt++) code = this.generate();
    const expiresAt = now + this.ttlMs;
    this.codes.set(code, { alexaUserId, expiresAt });
    return { ok: true, code, expiresAt };
  }

  /** The code an Alexa account was given and can still use, if any. Lets Alexa repeat a code instead of replacing it. */
  liveFor(alexaUserId: string): { code: string; expiresAt: number } | null {
    const now = this.now();
    for (const [code, live] of this.codes) {
      if (live.alexaUserId === alexaUserId && live.expiresAt > now) return { code, expiresAt: live.expiresAt };
    }
    return null;
  }

  /** Uses up a code. Succeeds at most once per code. */
  redeem(code: string, chatId: number): RedeemResult {
    const now = this.now();
    const fails = (this.failed.get(chatId) ?? []).filter((t) => now - t < this.redeemWindowMs);
    if (fails.length >= this.maxFailedRedeems) {
      this.failed.set(chatId, fails);
      return { ok: false, reason: "rate_limited" };
    }

    const normalized = normalizePairingCode(code);
    const live = normalized === null ? undefined : this.codes.get(normalized);
    if (normalized !== null && live) {
      // Single use: gone whether or not it was still in date.
      this.codes.delete(normalized);
      if (live.expiresAt > now) {
        this.failed.delete(chatId);
        return { ok: true, alexaUserId: live.alexaUserId };
      }
    }
    fails.push(now);
    this.failed.set(chatId, fails);
    return { ok: false, reason: live ? "expired" : "invalid" };
  }

  /** Drops expired codes and stale rate-limit entries so the maps cannot grow without bound. */
  private sweep(now: number): void {
    for (const [code, live] of this.codes) if (live.expiresAt <= now) this.codes.delete(code);
    for (const [key, times] of this.issued) {
      if (times.every((t) => now - t >= this.issueWindowMs)) this.issued.delete(key);
    }
    for (const [key, times] of this.failed) {
      if (times.every((t) => now - t >= this.redeemWindowMs)) this.failed.delete(key);
    }
  }
}
