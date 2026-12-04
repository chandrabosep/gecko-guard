/**
 * Small in-memory helpers for the agent's front-ends: a short conversation
 * memory per chat and a per-chat rate limit. Nothing here is written to disk;
 * a restart forgets it.
 */

export interface AgentTurn {
  user: string;
  assistant: string;
}

export interface ConversationMemoryOptions {
  /** Turns kept per conversation. */
  maxTurns?: number;
  /** A conversation is forgotten this long after its last message. */
  ttlMs?: number;
  /** Beyond this many conversations the least recently used one goes. */
  maxConversations?: number;
  /** Longest text kept per message. */
  maxChars?: number;
  now?: () => number;
}

export const MEMORY_TURNS = 6;
export const MEMORY_TTL_MS = 30 * 60_000;

export class ConversationMemory {
  private readonly store = new Map<string, { turns: AgentTurn[]; at: number }>();
  private readonly maxTurns: number;
  private readonly ttlMs: number;
  private readonly maxConversations: number;
  private readonly maxChars: number;
  private readonly now: () => number;

  constructor(options: ConversationMemoryOptions = {}) {
    this.maxTurns = options.maxTurns ?? MEMORY_TURNS;
    this.ttlMs = options.ttlMs ?? MEMORY_TTL_MS;
    this.maxConversations = options.maxConversations ?? 2_000;
    this.maxChars = options.maxChars ?? 1_500;
    this.now = options.now ?? Date.now;
  }

  /** The turns still remembered, oldest first. */
  get(key: string | number): AgentTurn[] {
    const id = String(key);
    const entry = this.store.get(id);
    if (!entry) return [];
    if (this.now() - entry.at > this.ttlMs) {
      this.store.delete(id);
      return [];
    }
    return [...entry.turns];
  }

  add(key: string | number, turn: AgentTurn): void {
    const id = String(key);
    const turns = this.get(id);
    turns.push({ user: turn.user.slice(0, this.maxChars), assistant: turn.assistant.slice(0, this.maxChars) });
    this.store.delete(id);
    this.store.set(id, { turns: turns.slice(-this.maxTurns), at: this.now() });
    while (this.store.size > this.maxConversations) {
      const oldest = this.store.keys().next();
      if (oldest.done) break;
      this.store.delete(oldest.value);
    }
  }

  clear(key: string | number): void {
    this.store.delete(String(key));
  }

  get size(): number {
    return this.store.size;
  }
}

export interface RateLimiterOptions {
  /** Calls allowed per window. */
  limit?: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
}

export type RateDecision = { ok: true; remaining: number } | { ok: false; retryAfterMs: number };

export const AGENT_CALLS_PER_HOUR = 20;

/** Sliding window: at most `limit` calls in any `windowMs`. Protects the API credits from one busy chat. */
export class RateLimiter {
  private readonly calls = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: RateLimiterOptions = {}) {
    this.limit = options.limit ?? AGENT_CALLS_PER_HOUR;
    this.windowMs = options.windowMs ?? 60 * 60_000;
    this.maxKeys = options.maxKeys ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  /** Counts one call if it is allowed. */
  take(key: string | number): RateDecision {
    const id = String(key);
    const now = this.now();
    const recent = (this.calls.get(id) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit) {
      this.calls.set(id, recent);
      const oldest = recent[0] ?? now;
      return { ok: false, retryAfterMs: Math.max(0, oldest + this.windowMs - now) };
    }
    recent.push(now);
    this.calls.delete(id);
    this.calls.set(id, recent);
    while (this.calls.size > this.maxKeys) {
      const oldest = this.calls.keys().next();
      if (oldest.done) break;
      this.calls.delete(oldest.value);
    }
    return { ok: true, remaining: this.limit - recent.length };
  }
}
