import { DEFAULT_RPC_URL, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "./constants.js";

/**
 * The few JSON-RPC calls the app needs, with plain `fetch`: balances for sell
 * amounts, and (only as a fallback) sending a transaction the user has already
 * signed and waiting for it to confirm.
 *
 * The URL can carry a provider key (Helius: ?api-key=…), so it is never put in
 * an error message or a log line.
 */

export type RpcErrorKind = "http" | "rpc" | "timeout" | "network" | "invalid_response";

export class RpcError extends Error {
  override readonly name = "RpcError";
  constructor(
    message: string,
    readonly kind: RpcErrorKind,
    /** JSON-RPC error code, or the HTTP status for kind "http". */
    readonly code?: number,
  ) {
    super(message);
  }
}

export interface TokenBalance {
  mint: string;
  /** Sum over the owner's accounts for this mint that are not frozen, in the token's smallest unit. */
  amountRaw: bigint;
  decimals: number;
  /** Raw amount sitting in frozen accounts. It cannot be moved, so it is never offered for sale. */
  frozenRaw: bigint;
}

export interface SignatureStatus {
  confirmationStatus: "processed" | "confirmed" | "finalized" | null;
  /** Null when the transaction succeeded. */
  err: unknown;
}

export type ConfirmOutcome =
  | { status: "confirmed" }
  /** It landed and the program rejected it (for a swap, usually the price moved past the slippage limit). */
  | { status: "failed"; err: unknown }
  /** Its blockhash ran out before it landed. It can never land now. */
  | { status: "expired" }
  /** We stopped waiting. It may still land. */
  | { status: "unknown" };

export interface SolanaRpcOptions {
  url?: string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface ParsedTokenAccount {
  account?: { data?: { parsed?: { info?: { mint?: unknown; state?: unknown; tokenAmount?: { amount?: unknown; decimals?: unknown } } } } };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class SolanaRpc {
  /** True when no SOLANA_RPC_URL was given and the public endpoint is in use. */
  readonly usesPublicEndpoint: boolean;
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private nextId = 1;

  constructor(options: SolanaRpcOptions = {}) {
    this.url = options.url ?? DEFAULT_RPC_URL;
    this.usesPublicEndpoint = options.url === undefined || options.url === DEFAULT_RPC_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  /** SOL balance in lamports. */
  async getBalance(owner: string): Promise<bigint> {
    const result = await this.call<{ value?: unknown }>("getBalance", [owner, { commitment: "confirmed" }]);
    return toBigInt(result?.value, "getBalance");
  }

  /** Every SPL token the owner holds, across the Token and Token-2022 programs, one row per mint. Zero balances are left out. */
  async getTokenBalances(owner: string): Promise<TokenBalance[]> {
    const lists = await Promise.all(
      [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((programId) =>
        this.call<{ value?: ParsedTokenAccount[] }>("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }]),
      ),
    );
    return sumAccounts(lists.flatMap((list) => list?.value ?? [])).filter((b) => b.amountRaw > 0n || b.frozenRaw > 0n);
  }

  /** The owner's balance of one mint (either token program), or null when they hold no account for it. */
  async getTokenBalance(owner: string, mint: string): Promise<TokenBalance | null> {
    const list = await this.call<{ value?: ParsedTokenAccount[] }>("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
    return sumAccounts(list?.value ?? []).find((b) => b.mint === mint) ?? null;
  }

  async getBlockHeight(): Promise<number> {
    const result = await this.call<unknown>("getBlockHeight", [{ commitment: "confirmed" }]);
    if (typeof result !== "number") throw new RpcError("getBlockHeight returned no number", "invalid_response");
    return result;
  }

  /**
   * Broadcasts a transaction that is already fully signed (base64). The node
   * simulates it first, so one that would fail is refused instead of costing a fee.
   * Sending the same signed transaction twice is harmless: it has one signature
   * and can only ever be processed once.
   */
  async sendRawTransaction(signedBase64: string): Promise<string> {
    const result = await this.call<unknown>("sendTransaction", [
      signedBase64,
      { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 5 },
    ]);
    if (typeof result !== "string" || result === "") throw new RpcError("sendTransaction returned no signature", "invalid_response");
    return result;
  }

  async getSignatureStatus(signature: string): Promise<SignatureStatus | null> {
    const result = await this.call<{ value?: Array<{ confirmationStatus?: unknown; err?: unknown } | null> }>("getSignatureStatuses", [
      [signature],
      { searchTransactionHistory: false },
    ]);
    const status = result?.value?.[0];
    if (!status) return null;
    const level = status.confirmationStatus;
    return {
      confirmationStatus: level === "processed" || level === "confirmed" || level === "finalized" ? level : null,
      err: status.err ?? null,
    };
  }

  /**
   * Waits until a sent transaction is confirmed, fails, or can no longer land
   * (the chain has passed `lastValidBlockHeight`). Network hiccups while polling
   * are ignored; giving up is reported as "unknown", never as a failure.
   */
  async confirm(signature: string, options: { lastValidBlockHeight?: number | null; timeoutMs?: number; pollMs?: number } = {}): Promise<ConfirmOutcome> {
    const deadline = this.now() + (options.timeoutMs ?? 75_000);
    const pollMs = options.pollMs ?? 1_500;
    for (;;) {
      try {
        const status = await this.getSignatureStatus(signature);
        if (status) {
          if (status.err !== null) return { status: "failed", err: status.err };
          if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") return { status: "confirmed" };
        } else if (options.lastValidBlockHeight != null && (await this.getBlockHeight()) > options.lastValidBlockHeight) {
          // One last look: it may have landed between the two calls.
          const last = await this.getSignatureStatus(signature);
          if (!last) return { status: "expired" };
          continue;
        }
      } catch {
        // Keep polling until the deadline.
      }
      if (this.now() + pollMs > deadline) return { status: "unknown" };
      await this.sleep(pollMs);
    }
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new RpcError(`${method}: ${timedOut ? "timed out" : "network error"}`, timedOut ? "timeout" : "network");
    }
    if (!response.ok) throw new RpcError(`${method}: HTTP ${response.status}`, "http", response.status);
    let body: { result?: T; error?: { code?: unknown; message?: unknown } };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw new RpcError(`${method}: response was not JSON`, "invalid_response");
    }
    if (body.error) {
      const code = typeof body.error.code === "number" ? body.error.code : undefined;
      const message = typeof body.error.message === "string" ? body.error.message.slice(0, 300) : "unknown error";
      throw new RpcError(`${method}: ${message}`, "rpc", code);
    }
    return body.result as T;
  }
}

function toBigInt(value: unknown, what: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new RpcError(`${what} returned no amount`, "invalid_response");
}

function sumAccounts(accounts: ParsedTokenAccount[]): TokenBalance[] {
  const byMint = new Map<string, TokenBalance>();
  for (const item of accounts) {
    const info = item.account?.data?.parsed?.info;
    const mint = info?.mint;
    const amount = info?.tokenAmount?.amount;
    const decimals = info?.tokenAmount?.decimals;
    if (typeof mint !== "string" || typeof amount !== "string" || !/^\d+$/.test(amount) || typeof decimals !== "number") continue;
    const row = byMint.get(mint) ?? { mint, amountRaw: 0n, decimals, frozenRaw: 0n };
    if (info?.state === "frozen") row.frozenRaw += BigInt(amount);
    else row.amountRaw += BigInt(amount);
    byMint.set(mint, row);
  }
  return [...byMint.values()];
}
