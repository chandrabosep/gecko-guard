import { randomBytes } from "node:crypto";
import { decodePublicKey } from "../solana/base58.js";
import { verifyEd25519 } from "../solana/ed25519.js";
import { walletPageUrl } from "./links.js";
import type { WalletLink, WalletStore } from "./store.js";
import { TicketBook } from "./tickets.js";

/**
 * Connecting a wallet to a Telegram chat.
 *
 *   1. /wallet in the chat makes a one-time link to our connect page.
 *   2. The page, opened inside the wallet app, asks the wallet for its address
 *      and asks the server for the message to sign.
 *   3. The wallet signs that message (no transaction, no fee).
 *   4. The server rebuilds the message itself, checks the Ed25519 signature
 *      against the address, and only then stores chat -> address.
 *
 * So an address is only ever marked "signed" for a chat after its owner signed
 * a message naming that chat's link. The page supplies nothing but the address
 * and the signature.
 */

export const CONNECT_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;

interface PendingConnect {
  chatId: number;
  /** Who the chat belongs to, as shown in the message the wallet signs. */
  label: string;
  nonce: string;
  attempts: number;
}

export type ConnectFailure = "unknown_link" | "bad_address" | "bad_signature" | "too_many_attempts";

export interface ConnectMessageInput {
  host: string;
  address: string;
  label: string;
  nonce: string;
  expiresAt: number;
}

/**
 * The text the wallet shows and signs. Plain sentences on purpose: it is not a
 * "Sign-In with Solana" message, which wallets validate against their own format.
 */
export function connectMessage(input: ConnectMessageInput): string {
  return [
    "Gecko Guard: connect this wallet to Telegram",
    "",
    `I am linking this wallet to the Telegram chat of ${input.label}, so Gecko Guard can show my portfolio there and prepare trades for me to approve.`,
    "",
    "This is not a transaction. It costs nothing and cannot move funds.",
    "",
    `Site: ${input.host}`,
    `Wallet: ${input.address}`,
    `Code: ${input.nonce}`,
    `Valid until: ${new Date(input.expiresAt).toISOString()}`,
  ].join("\n");
}

/** A name safe to show inside a signed message: printable ASCII, short. */
export function chatLabel(name: string | undefined, username: string | undefined): string {
  const clean = (text: string) => text.replace(/[^\x20-\x7E]/g, "").replace(/\s+/g, " ").trim().slice(0, 32);
  const user = username ? clean(username).replace(/[^A-Za-z0-9_]/g, "") : "";
  if (user) return `@${user}`;
  const first = name ? clean(name) : "";
  return first || "this Telegram user";
}

export interface WalletConnectorOptions {
  store: WalletStore;
  /** https origin the pages are served from. */
  publicBaseUrl: string;
  ttlMs?: number;
  now?: () => number;
  randomToken?: () => string;
  /** Runs after a wallet has been linked (the bot posts a confirmation). A failure here never fails the link. */
  onConnected?: (link: WalletLink) => void | Promise<void>;
}

export class WalletConnector {
  readonly publicBaseUrl: string;
  readonly ttlMs: number;
  private readonly host: string;
  private readonly store: WalletStore;
  private readonly now: () => number;
  private readonly pending: TicketBook<PendingConnect>;
  private onConnected: WalletConnectorOptions["onConnected"];

  constructor(options: WalletConnectorOptions) {
    this.store = options.store;
    this.publicBaseUrl = options.publicBaseUrl.replace(/\/+$/, "");
    this.host = new URL(this.publicBaseUrl).host;
    this.ttlMs = options.ttlMs ?? CONNECT_TTL_MS;
    this.now = options.now ?? Date.now;
    this.pending = new TicketBook<PendingConnect>({
      ttlMs: this.ttlMs,
      now: this.now,
      ...(options.randomToken ? { randomToken: options.randomToken } : {}),
    });
    this.onConnected = options.onConnected;
  }

  /** Sets what runs after a wallet has been linked. */
  onLinked(listener: NonNullable<WalletConnectorOptions["onConnected"]>): void {
    this.onConnected = listener;
  }

  /** A fresh one-time connect link for a chat. Any earlier link for the same chat stops working. */
  start(chatId: number, label: string): { token: string; url: string; expiresAt: number } {
    this.pending.revokeWhere((p) => p.chatId === chatId);
    const ticket = this.pending.issue({ chatId, label, nonce: randomBytes(9).toString("base64url"), attempts: 0 });
    return { token: ticket.token, url: walletPageUrl(this.publicBaseUrl, "connect", ticket.token), expiresAt: ticket.expiresAt };
  }

  /** What the connect page shows before the wallet is asked for anything. Null for a link that is unknown, used or expired. */
  describe(token: string): { label: string; expiresAt: number } | null {
    const ticket = this.pending.peek(token);
    return ticket ? { label: ticket.value.label, expiresAt: ticket.expiresAt } : null;
  }

  /** The exact message this link expects the given wallet to sign. */
  challenge(token: string, address: string): { ok: true; message: string } | { ok: false; reason: ConnectFailure } {
    const ticket = this.pending.peek(token);
    if (!ticket) return { ok: false, reason: "unknown_link" };
    if (!decodePublicKey(address)) return { ok: false, reason: "bad_address" };
    return {
      ok: true,
      message: connectMessage({ host: this.host, address, label: ticket.value.label, nonce: ticket.value.nonce, expiresAt: ticket.expiresAt }),
    };
  }

  /**
   * Checks the wallet's signature over the challenge and, if it is valid, links
   * the wallet to the chat and uses the link up. A wrong signature leaves the
   * link usable for a few more tries.
   */
  async verify(token: string, address: string, signature: Uint8Array): Promise<{ ok: true; link: WalletLink } | { ok: false; reason: ConnectFailure }> {
    const ticket = this.pending.peek(token);
    if (!ticket) return { ok: false, reason: "unknown_link" };
    const key = decodePublicKey(address);
    if (!key) return { ok: false, reason: "bad_address" };

    const message = connectMessage({ host: this.host, address, label: ticket.value.label, nonce: ticket.value.nonce, expiresAt: ticket.expiresAt });
    if (!verifyEd25519(new TextEncoder().encode(message), signature, key)) {
      ticket.value.attempts++;
      if (ticket.value.attempts >= MAX_ATTEMPTS) {
        this.pending.revoke(token);
        return { ok: false, reason: "too_many_attempts" };
      }
      return { ok: false, reason: "bad_signature" };
    }

    // Single use: gone before anything else can go wrong.
    if (!this.pending.consume(token)) return { ok: false, reason: "unknown_link" };
    const link: WalletLink = { chatId: ticket.value.chatId, address, mode: "signed", linkedAt: new Date(this.now()).toISOString() };
    await this.store.set(link);
    void Promise.resolve()
      .then(() => this.onConnected?.(link))
      .catch(() => undefined);
    return { ok: true, link };
  }
}
