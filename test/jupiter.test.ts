import { describe, expect, it } from "vitest";
import { JupiterClient, JupiterError, ORDER_INTERVAL_MS, parseExecute, parseOrder, priceImpactPercent } from "../src/solana/jupiter.js";
import { RECORDED_INSUFFICIENT, RECORDED_ORDER, RECORDED_QUOTE } from "./helpers/solana.js";

/**
 * The Jupiter client against responses recorded from the live API
 * (test/fixtures/solana) and a scripted fetch. No network.
 */

const SOL = "So11111111111111111111111111111111111111112";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function scripted(replies: Array<{ status?: number; body: unknown } | Error>) {
  const requests: Array<{ url: string; init: RequestInit | undefined; at: number }> = [];
  const clock = { now: 1_000_000 };
  const sleeps: number[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    requests.push({ url: String(url), init, at: clock.now });
    const reply = replies[requests.length - 1];
    if (!reply) throw new Error("more requests than scripted");
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  const options = {
    fetchImpl,
    now: () => clock.now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock.now += ms;
    },
  };
  return { requests, sleeps, clock, options };
}

describe("reading a recorded /order response", () => {
  it("takes every number from the response: amounts as bigint, impact as a percent loss", () => {
    const order = parseOrder(RECORDED_ORDER);
    expect(order.inputMint).toBe(SOL);
    expect(order.outputMint).toBe(BONK);
    expect(order.inAmount).toBe(10_000_000n);
    expect(order.outAmount).toBe(BigInt(String(RECORDED_ORDER["outAmount"])));
    expect(order.minOutAmount).toBe(BigInt(String(RECORDED_ORDER["otherAmountThreshold"])));
    expect(order.slippageBps).toBe(RECORDED_ORDER["slippageBps"]);
    expect(order.feeBps).toBe(RECORDED_ORDER["feeBps"]);
    expect(order.inUsdValue).toBe(RECORDED_ORDER["inUsdValue"]);
    expect(order.requestId).toBe(RECORDED_ORDER["requestId"]);
    expect(order.transaction).toBe(RECORDED_ORDER["transaction"]);
    expect(order.lastValidBlockHeight).toBe(Number(RECORDED_ORDER["lastValidBlockHeight"]));
    expect(order.errorCode).toBeNull();
    // Jupiter's `priceImpact` is in percent and signed: negative means the user loses. It is kept as a loss, never below zero.
    expect(order.priceImpactPct).toBeCloseTo(Math.max(0, -Number(RECORDED_ORDER["priceImpact"])), 10);
    expect(order.priceImpactPct).toBeLessThan(5);
  });

  it("a quote without a taker has no transaction", () => {
    const quote = parseOrder(RECORDED_QUOTE);
    expect(quote.transaction).toBeNull();
    expect(quote.outAmount).toBeGreaterThan(0n);
  });

  it("a wallet that cannot pay gets an error code and no transaction", () => {
    const broke = parseOrder(RECORDED_INSUFFICIENT);
    expect(broke.transaction).toBeNull();
    expect(broke.errorCode).toBe(1);
    expect(broke.errorMessage).toBe("Insufficient funds");
  });

  it("price impact: percent field first, the fraction field as a fallback, favourable moves count as zero", () => {
    // The two fields as Jupiter sent them for one live quote: percent, and the same thing as a fraction.
    expect(priceImpactPercent({ priceImpact: -0.5931131807936062, priceImpactPct: "-0.005931131807936062" })).toBeCloseTo(0.5931131807936062, 12);
    expect(priceImpactPercent({ priceImpactPct: "-0.012" })).toBeCloseTo(1.2);
    expect(priceImpactPercent({ priceImpact: 0.2 })).toBe(0);
    expect(priceImpactPercent({})).toBeNull();
    expect(priceImpactPercent({ priceImpact: "n/a" })).toBeNull();
  });

  it("a response without its amounts is an error, never a made-up quote", () => {
    expect(() => parseOrder({ requestId: "x", inputMint: SOL, outputMint: BONK })).toThrow(JupiterError);
    expect(() => parseOrder({ ...RECORDED_ORDER, outAmount: "12.5" })).toThrow(JupiterError);
  });
});

describe("JupiterClient", () => {
  it("asks /order with the mints, the raw amount and the taker, and sends the key only as a header", async () => {
    const s = scripted([{ body: RECORDED_ORDER }]);
    const client = new JupiterClient({ ...s.options, apiKey: "jup_TEST_KEY" });
    await client.order({ inputMint: SOL, outputMint: BONK, amount: 10_000_000n, taker: "TakerAddress" });
    const url = new URL(s.requests[0]!.url);
    expect(url.origin + url.pathname).toBe("https://api.jup.ag/swap/v2/order");
    expect(Object.fromEntries(url.searchParams)).toEqual({ inputMint: SOL, outputMint: BONK, amount: "10000000", taker: "TakerAddress" });
    expect(s.requests[0]!.url).not.toContain("jup_TEST_KEY");
    expect((s.requests[0]!.init?.headers as Record<string, string>)["x-api-key"]).toBe("jup_TEST_KEY");
  });

  it("only sets slippage when told to, because setting it changes how Jupiter routes", async () => {
    const s = scripted([{ body: RECORDED_ORDER }, { body: RECORDED_ORDER }]);
    const client = new JupiterClient(s.options);
    await client.order({ inputMint: SOL, outputMint: BONK, amount: 1n });
    await client.order({ inputMint: SOL, outputMint: BONK, amount: 1n, slippageBps: 300 });
    expect(new URL(s.requests[0]!.url).searchParams.has("slippageBps")).toBe(false);
    expect(new URL(s.requests[1]!.url).searchParams.get("slippageBps")).toBe("300");
  });

  it("spaces /order calls to stay inside the keyless rate limit, even when they are asked for at once", async () => {
    const s = scripted([{ body: RECORDED_QUOTE }, { body: RECORDED_QUOTE }, { body: RECORDED_QUOTE }]);
    const client = new JupiterClient(s.options);
    await Promise.all([1n, 2n, 3n].map((amount) => client.order({ inputMint: SOL, outputMint: BONK, amount })));
    const times = s.requests.map((r) => r.at);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(ORDER_INTERVAL_MS.keyless);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(ORDER_INTERVAL_MS.keyless);
    // In the order they were asked.
    expect(s.requests.map((r) => new URL(r.url).searchParams.get("amount"))).toEqual(["1", "2", "3"]);
  });

  it("with a key the spacing is shorter", async () => {
    const s = scripted([{ body: RECORDED_QUOTE }, { body: RECORDED_QUOTE }]);
    const client = new JupiterClient({ ...s.options, apiKey: "jup_x" });
    await client.order({ inputMint: SOL, outputMint: BONK, amount: 1n });
    await client.order({ inputMint: SOL, outputMint: BONK, amount: 2n });
    expect(s.requests[1]!.at - s.requests[0]!.at).toBe(ORDER_INTERVAL_MS.withKey);
  });

  it("tries once more after a 429, then gives up with a rate-limit error", async () => {
    const ok = scripted([{ status: 429, body: { error: "Rate limit exceeded" } }, { body: RECORDED_QUOTE }]);
    await expect(new JupiterClient(ok.options).order({ inputMint: SOL, outputMint: BONK, amount: 1n })).resolves.toMatchObject({ inputMint: SOL });
    expect(ok.requests).toHaveLength(2);

    const stuck = scripted([{ status: 429, body: {} }, { status: 429, body: {} }]);
    const err = await new JupiterClient(stuck.options).order({ inputMint: SOL, outputMint: BONK, amount: 1n }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "JupiterError", kind: "rate_limit" });
    expect(stuck.requests).toHaveLength(2);
  });

  it("a refused request carries Jupiter's own reason; a failed queue entry does not block the next one", async () => {
    const s = scripted([{ status: 400, body: { error: "Invalid outputMint" } }, { body: RECORDED_QUOTE }]);
    const client = new JupiterClient(s.options);
    const err = await client.order({ inputMint: SOL, outputMint: "nope", amount: 1n }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "bad_request", message: "Invalid outputMint", status: 400 });
    await expect(client.order({ inputMint: SOL, outputMint: BONK, amount: 1n })).resolves.toBeDefined();
  });

  it("network trouble and server errors are told apart", async () => {
    const down = scripted([new TypeError("fetch failed")]);
    await expect(new JupiterClient(down.options).order({ inputMint: SOL, outputMint: BONK, amount: 1n })).rejects.toMatchObject({ kind: "network" });
    const broken = scripted([{ status: 502, body: { error: "bad gateway" } }]);
    await expect(new JupiterClient(broken.options).order({ inputMint: SOL, outputMint: BONK, amount: 1n })).rejects.toMatchObject({ kind: "server" });
  });

  it("/execute posts the signed transaction with the request id and reads the result", async () => {
    const s = scripted([{ body: { status: "Success", signature: "5ig", code: 0, totalInputAmount: "10000000", totalOutputAmount: "32000000000" } }]);
    const result = await new JupiterClient(s.options).execute({ signedTransaction: "AAEC", requestId: "req-9" });
    expect(s.requests[0]!.url).toBe("https://api.jup.ag/swap/v2/execute");
    expect(s.requests[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(s.requests[0]!.init?.body))).toEqual({ signedTransaction: "AAEC", requestId: "req-9" });
    expect(result).toEqual({ status: "Success", signature: "5ig", code: 0, error: null, totalInputAmount: 10_000_000n, totalOutputAmount: 32_000_000_000n });
  });

  it("a swap Jupiter rejects is an answer with a code, whatever the HTTP status", async () => {
    const rejected = scripted([{ status: 400, body: { error: "Invalid message bytes", code: -3 } }]);
    expect(await new JupiterClient(rejected.options).execute({ signedTransaction: "AA", requestId: "r" })).toMatchObject({ status: "Failed", code: -3, error: "Invalid message bytes" });

    expect(parseExecute({ status: "Failed", signature: "5ig", code: 6001, error: "Slippage tolerance exceeded" })).toMatchObject({ status: "Failed", code: 6001, signature: "5ig" });
    // Anything that is not an explicit success is a failure.
    expect(parseExecute({ signature: "5ig" }).status).toBe("Failed");
  });

  it("an /execute outage with no code in the body is thrown, so the caller can try another way", async () => {
    const s = scripted([{ status: 500, body: { error: "internal" } }]);
    await expect(new JupiterClient(s.options).execute({ signedTransaction: "AA", requestId: "r" })).rejects.toMatchObject({ kind: "server" });
  });
});
