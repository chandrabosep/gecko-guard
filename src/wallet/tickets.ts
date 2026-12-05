import { randomBytes } from "node:crypto";

/**
 * One-time tokens for the links the bot hands out ("connect this wallet",
 * "approve this trade"). Each is 256 random bits, lives a few minutes, and is
 * tied to whatever the caller stored with it (a chat, a wallet, a trade).
 * Memory only: a restart cancels every pending link, which is the safe side.
 */

export interface Ticket<T> {
  token: string;
  value: T;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface TicketBookOptions {
  ttlMs: number;
  now?: () => number;
  /** Oldest tickets are dropped beyond this many. */
  maxTickets?: number;
  /** Token source (tests). */
  randomToken?: () => string;
}

/** 43 URL-safe characters carrying 256 bits. */
export function randomUrlToken(): string {
  return randomBytes(32).toString("base64url");
}

/** What a link token must look like before it is even looked up. */
export function isTokenShaped(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{20,128}$/.test(value);
}

export class TicketBook<T> {
  private readonly tickets = new Map<string, Ticket<T>>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxTickets: number;
  private readonly randomToken: () => string;

  constructor(options: TicketBookOptions) {
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
    this.maxTickets = options.maxTickets ?? 2_000;
    this.randomToken = options.randomToken ?? randomUrlToken;
  }

  issue(value: T): Ticket<T> {
    this.sweep();
    const ticket: Ticket<T> = { token: this.randomToken(), value, expiresAt: this.now() + this.ttlMs };
    this.tickets.set(ticket.token, ticket);
    while (this.tickets.size > this.maxTickets) {
      const oldest = this.tickets.keys().next();
      if (oldest.done) break;
      this.tickets.delete(oldest.value);
    }
    return ticket;
  }

  /** The live ticket for a token, or null when it is unknown, used up or expired. Does not use it up. */
  peek(token: string): Ticket<T> | null {
    const ticket = this.tickets.get(token);
    if (!ticket) return null;
    if (ticket.expiresAt <= this.now()) {
      this.tickets.delete(token);
      return null;
    }
    return ticket;
  }

  /** Uses a ticket up: the first call returns its value, every later call null. */
  consume(token: string): T | null {
    const ticket = this.peek(token);
    if (!ticket) return null;
    this.tickets.delete(token);
    return ticket.value;
  }

  revoke(token: string): void {
    this.tickets.delete(token);
  }

  /** Drops every ticket the predicate picks (for example a chat's earlier links when it asks for a new one). */
  revokeWhere(predicate: (value: T) => boolean): void {
    for (const [token, ticket] of this.tickets) if (predicate(ticket.value)) this.tickets.delete(token);
  }

  get size(): number {
    return this.tickets.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [token, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(token);
  }
}
