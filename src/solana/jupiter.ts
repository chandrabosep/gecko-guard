/**
 * Jupiter Swap API V2 (https://api.jup.ag/swap/v2), with plain `fetch`.
 *
 *   GET  /order    a quote and, when `taker` is given, an unsigned transaction for that wallet
 *   POST /execute  lands a transaction from /order that the wallet has signed
 *
 * Mainnet only. The server never signs: it passes the unsigned transaction to
 * the user's wallet and the signed one back to Jupiter.
 *
 * Works without an API key at 0.5 requests a second, so /order calls are
 * queued here and spaced out instead of being refused with HTTP 429.
 */

export const JUPITER_SWAP_BASE_URL = "https://api.jup.ag/swap/v2";

/** Spacing between /order calls: keyless is 0.5 req/s, a free key 1 req/s. A little slack on top. */
export const ORDER_INTERVAL_MS = { keyless: 2_100, withKey: 1_050 } as const;

export type JupiterErrorKind = "bad_request" | "rate_limit" | "server" | "timeout" | "network" | "invalid_response";

export class JupiterError extends Error {
  override readonly name = "JupiterError";
  constructor(
    message: string,
    readonly kind: JupiterErrorKind,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface OrderParams {
  inputMint: string;
  outputMint: string;
  /** In the input token's smallest unit. Jupiter swaps an exact input amount (ExactIn). */
  amount: bigint;
  /** The wallet that will sign. Without it the answer is a quote only. */
  taker?: string | undefined;
  /** Leave out to let Jupiter choose. Setting it switches the order to "manual" mode. */
  slippageBps?: number | undefined;
}

/** The parts of an /order response this app reads. Every value is Jupiter's; nothing is derived except the units noted. */
export interface JupiterOrder {
  requestId: string;
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  /** Estimated output, smallest unit. */
  outAmount: bigint;
  /** The least the swap may pay out before it reverts (slippage applied). */
  minOutAmount: bigint | null;
  slippageBps: number | null;
  /** Price impact in percent, as a loss: 0.59 means the trade moves the price 0.59% against the user. Null when Jupiter did not say. */
  priceImpactPct: number | null;
  /** Jupiter's platform fee in basis points, already taken out of the quoted amounts. */
  feeBps: number | null;
  feeMint: string | null;
  router: string | null;
  inUsdValue: number | null;
  outUsdValue: number | null;
  /** Base64 unsigned transaction. Null for a quote without a taker, or when it could not be built (see errorCode). */
  transaction: string | null;
  lastValidBlockHeight: number | null;
  signatureFeeLamports: number | null;
  prioritizationFeeLamports: number | null;
  rentFeeLamports: number | null;
  /** Jupiter pays the network fee for this swap. */
  gasless: boolean;
  /** Set when a taker was given and no transaction could be built: 1 = insufficient funds, 2 = not enough SOL for fees. */
  errorCode: number | null;
  errorMessage: string | null;
}

export interface ExecuteParams {
  /** Base64 transaction signed by the taker. */
  signedTransaction: string;
  requestId: string;
}

export interface JupiterExecuteResult {
  status: "Success" | "Failed";
  signature: string | null;
  /** 0 on success. Negative: Jupiter could not accept or land it. Positive: the program's own error code on chain. */
  code: number | null;
  error: string | null;
  /** Amounts that actually moved, smallest units. */
  totalInputAmount: bigint | null;
  totalOutputAmount: bigint | null;
}

export interface JupiterClientOptions {
  apiKey?: string | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** /execute waits for the transaction to land, so it gets longer. */
  executeTimeoutMs?: number;
  /** Minimum spacing between /order calls. Defaults by whether a key is set. */
  orderIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function finite(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function rawAmount(value: unknown): bigint | null {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * Price impact as a positive percent loss. Jupiter sends `priceImpact` in
 * percent (-0.59) and `priceImpactPct` as a fraction ("-0.0059"); negative means
 * the user loses. A favourable impact is reported as 0.
 */
export function priceImpactPercent(raw: { priceImpact?: unknown; priceImpactPct?: unknown }): number | null {
  const percent = finite(raw.priceImpact);
  if (percent !== null) return Math.max(0, -percent);
  const fraction = finite(raw.priceImpactPct);
  return fraction === null ? null : Math.max(0, -fraction * 100);
}

export function parseOrder(raw: Record<string, unknown>): JupiterOrder {
  const requestId = text(raw["requestId"]);
  const inputMint = text(raw["inputMint"]);
  const outputMint = text(raw["outputMint"]);
  const inAmount = rawAmount(raw["inAmount"]);
  const outAmount = rawAmount(raw["outAmount"]);
  if (!requestId || !inputMint || !outputMint || inAmount === null || outAmount === null) {
    throw new JupiterError("the order response is missing its amounts", "invalid_response");
  }
  const fee = finite(raw["feeBps"]) ?? finite((raw["platformFee"] as { feeBps?: unknown } | null | undefined)?.feeBps);
  return {
    requestId,
    inputMint,
    outputMint,
    inAmount,
    outAmount,
    minOutAmount: rawAmount(raw["otherAmountThreshold"]),
    slippageBps: finite(raw["slippageBps"]),
    priceImpactPct: priceImpactPercent(raw),
    feeBps: fee,
    feeMint: text(raw["feeMint"]),
    router: text(raw["router"]),
    inUsdValue: finite(raw["inUsdValue"]),
    outUsdValue: finite(raw["outUsdValue"]),
    transaction: text(raw["transaction"]),
    lastValidBlockHeight: finite(raw["lastValidBlockHeight"]),
    signatureFeeLamports: finite(raw["signatureFeeLamports"]),
    prioritizationFeeLamports: finite(raw["prioritizationFeeLamports"]),
    rentFeeLamports: finite(raw["rentFeeLamports"]),
    gasless: raw["gasless"] === true,
    errorCode: finite(raw["errorCode"]),
    errorMessage: text(raw["errorMessage"]) ?? text(raw["error"]),
  };
}

export function parseExecute(raw: Record<string, unknown>): JupiterExecuteResult {
  const status = raw["status"] === "Success" ? "Success" : "Failed";
  return {
    status,
    signature: text(raw["signature"]),
    code: finite(raw["code"]),
    error: text(raw["error"]),
    totalInputAmount: rawAmount(raw["totalInputAmount"]) ?? rawAmount(raw["inputAmountResult"]),
    totalOutputAmount: rawAmount(raw["totalOutputAmount"]) ?? rawAmount(raw["outputAmountResult"]),
  };
}

export class JupiterClient {
  readonly hasApiKey: boolean;
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly executeTimeoutMs: number;
  private readonly orderIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private lastOrderAt = Number.NEGATIVE_INFINITY;

  constructor(options: JupiterClientOptions = {}) {
    const apiKey = options.apiKey?.trim() || undefined;
    this.hasApiKey = apiKey !== undefined;
    this.baseUrl = (options.baseUrl ?? JUPITER_SWAP_BASE_URL).replace(/\/+$/, "");
    // The key travels only in this header: never in a URL, a log line or an error.
    this.headers = apiKey ? { "x-api-key": apiKey } : {};
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.executeTimeoutMs = options.executeTimeoutMs ?? 45_000;
    this.orderIntervalMs = options.orderIntervalMs ?? (apiKey ? ORDER_INTERVAL_MS.withKey : ORDER_INTERVAL_MS.keyless);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  /** A fresh quote, plus the unsigned transaction when `taker` is given. Calls are spaced to stay inside the rate limit. */
  order(params: OrderParams): Promise<JupiterOrder> {
    const run = async (): Promise<JupiterOrder> => {
      const query = new URLSearchParams({ inputMint: params.inputMint, outputMint: params.outputMint, amount: params.amount.toString() });
      if (params.taker) query.set("taker", params.taker);
      if (params.slippageBps !== undefined) query.set("slippageBps", String(Math.round(params.slippageBps)));
      for (let attempt = 0; ; attempt++) {
        const wait = this.lastOrderAt + this.orderIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
        this.lastOrderAt = this.now();
        try {
          return parseOrder(await this.request(`/order?${query}`, { method: "GET", headers: this.headers }, this.timeoutMs));
        } catch (err) {
          // One more try after a 429, a full interval later.
          if (err instanceof JupiterError && err.kind === "rate_limit" && attempt === 0) continue;
          throw err;
        }
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Hands a signed /order transaction to Jupiter to land. A swap that failed is
   * a normal answer here (status "Failed" with a code), not an exception; only
   * transport problems throw.
   */
  async execute(params: ExecuteParams): Promise<JupiterExecuteResult> {
    const raw = await this.request(
      "/execute",
      {
        method: "POST",
        headers: { ...this.headers, "content-type": "application/json" },
        body: JSON.stringify({ signedTransaction: params.signedTransaction, requestId: params.requestId }),
      },
      this.executeTimeoutMs,
      true,
    );
    return parseExecute(raw);
  }

  private async request(path: string, init: RequestInit, timeoutMs: number, bodyOnError = false): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new JupiterError(timedOut ? "Jupiter did not answer in time" : "could not reach Jupiter", timedOut ? "timeout" : "network");
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    if (response.ok) {
      if (!record) throw new JupiterError("Jupiter's answer was not JSON", "invalid_response", response.status);
      return record;
    }
    // /execute reports a rejected transaction as 4xx/5xx with a code in the body: that is an answer, not an outage.
    if (bodyOnError && record && (record["code"] !== undefined || record["status"] !== undefined)) return { ...record, status: "Failed" };
    const reason = text(record?.["error"]) ?? text(record?.["message"]) ?? `HTTP ${response.status}`;
    if (response.status === 429) throw new JupiterError("Jupiter is rate limiting requests", "rate_limit", 429);
    if (response.status >= 500) throw new JupiterError(`Jupiter error: ${reason.slice(0, 200)}`, "server", response.status);
    throw new JupiterError(reason.slice(0, 200), "bad_request", response.status);
  }
}
