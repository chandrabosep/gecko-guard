import { describe, expect, it, vi } from "vitest";
import { TtlCache } from "../src/coingecko/cache.js";
import { COINGECKO_HOSTS, CoinGeckoClient, CoinGeckoError } from "../src/coingecko/client.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

type FetchArgs = Parameters<typeof fetch>;

function mockFetch(handler: (url: URL, init: FetchArgs[1]) => Response | Promise<Response>) {
  return vi.fn(async (input: FetchArgs[0], init?: FetchArgs[1]) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return handler(url, init);
  });
}

describe("CoinGeckoClient host and header by plan", () => {
  it("demo plan uses api.coingecko.com with x-cg-demo-api-key", async () => {
    const fetchImpl = mockFetch(() => json({ data: null }));
    const client = new CoinGeckoClient({ plan: "demo", apiKey: "demo-key", fetchImpl });
    await client.getTokenInfo(MINT);
    const [input, init] = fetchImpl.mock.calls[0]!;
    expect(String(input)).toBe(`https://api.coingecko.com/api/v3/onchain/networks/solana/tokens/${MINT}/info`);
    expect(init?.headers).toMatchObject({ "x-cg-demo-api-key": "demo-key" });
    expect(init?.headers).not.toHaveProperty("x-cg-pro-api-key");
  });

  it("pro plan uses pro-api.coingecko.com with x-cg-pro-api-key", async () => {
    const fetchImpl = mockFetch(() => json({ data: null }));
    const client = new CoinGeckoClient({ plan: "pro", apiKey: "pro-key", fetchImpl });
    await client.getToken(MINT);
    const [input, init] = fetchImpl.mock.calls[0]!;
    expect(String(input)).toBe(`${COINGECKO_HOSTS.pro.baseUrl}/onchain/networks/solana/tokens/${MINT}?include=top_pools`);
    expect(init?.headers).toMatchObject({ "x-cg-pro-api-key": "pro-key" });
    expect(init?.headers).not.toHaveProperty("x-cg-demo-api-key");
  });

  it("never puts the key in the URL", async () => {
    const fetchImpl = mockFetch(() => json({ data: [] }));
    const client = new CoinGeckoClient({ plan: "demo", apiKey: "secret-key", fetchImpl });
    await client.searchPools("pepe");
    expect(String(fetchImpl.mock.calls[0]![0])).not.toContain("secret-key");
  });
});

describe("CoinGeckoClient caching", () => {
  it("serves repeat calls from the TTL cache and refetches after expiry", async () => {
    let now = 1_000_000;
    const fetchImpl = mockFetch(() => json({ data: { id: "x", type: "token", attributes: {} } }));
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl, cache: new TtlCache(10, () => now) });
    await client.getTokenInfo(MINT);
    await client.getTokenInfo(MINT);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 5 * 60_000 + 1;
    await client.getTokenInfo(MINT);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("shares one request between concurrent identical calls", async () => {
    const fetchImpl = mockFetch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return json({ data: [] });
    });
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl });
    await Promise.all([client.searchPools("pepe"), client.searchPools("pepe"), client.searchPools("pepe")]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("CoinGeckoClient 429 backoff", () => {
  it("retries with growing waits, then succeeds", async () => {
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const fetchImpl = mockFetch(() => (++calls <= 2 ? json({ status: { error_code: 429, error_message: "slow down" } }, 429) : json({ data: [] })));
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl, sleep, backoffBaseMs: 1_000, maxBackoffMs: 8_000 });
    await expect(client.searchPools("pepe")).resolves.toEqual({ data: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const waits = sleep.mock.calls.map((c) => (c as unknown as [number])[0]);
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(1_000);
    expect(waits[0]).toBeLessThan(1_300);
    expect(waits[1]).toBeGreaterThanOrEqual(2_000);
    expect(waits[1]).toBeLessThan(2_300);
  });

  it("honours Retry-After (capped)", async () => {
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const fetchImpl = mockFetch(() => (++calls === 1 ? json({}, 429, { "retry-after": "3" }) : json({ data: [] })));
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl, sleep });
    await client.searchPools("pepe");
    expect(sleep).toHaveBeenCalledWith(3_000);
  });

  it("gives up with a rate_limit error after maxRetries", async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = mockFetch(() => json({}, 429));
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl, sleep, maxRetries: 2 });
    await expect(client.searchPools("pepe")).rejects.toMatchObject({ name: "CoinGeckoError", kind: "rate_limit", status: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe("CoinGeckoClient errors", () => {
  it("maps 404 to null for token lookups", async () => {
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl: mockFetch(() => json({ error: "coin not found" }, 404)) });
    await expect(client.getTokenInfo(MINT)).resolves.toBeNull();
    await expect(client.getCoin("nope")).resolves.toBeNull();
  });

  it("maps 401 to an auth error", async () => {
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl: mockFetch(() => json({ error: "Requests without API key are not allowed for this endpoint" }, 401)) });
    await expect(client.getTokenInfo(MINT)).rejects.toMatchObject({ kind: "auth", status: 401 });
  });

  it("explains a key/host mismatch (10010 / 10011)", async () => {
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl: mockFetch(() => json({ status: { error_code: 10010, error_message: "wrong host" } }, 400)) });
    const err = await client.getTokenInfo(MINT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoinGeckoError);
    expect(err).toMatchObject({ kind: "auth", code: 10010 });
    expect((err as CoinGeckoError).message).toContain("COINGECKO_PLAN");
  });

  it("times out slow requests", async () => {
    const fetchImpl = mockFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl, timeoutMs: 20, maxRetries: 0 });
    await expect(client.getTokenInfo(MINT)).rejects.toMatchObject({ kind: "timeout" });
  });
});

describe("top holders by plan", () => {
  it("demo plan skips the call entirely", async () => {
    const fetchImpl = mockFetch(() => json({}));
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl });
    await expect(client.getTopHolders(MINT)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("pro plan calls it, and degrades to null if the plan does not include it (10005)", async () => {
    const ok = mockFetch(() => json({ data: { attributes: { holders: [] } } }));
    await new CoinGeckoClient({ plan: "pro", apiKey: "k", fetchImpl: ok }).getTopHolders(MINT);
    expect(String(ok.mock.calls[0]![0])).toContain(`/tokens/${MINT}/top_holders?holders=40`);

    const gated = mockFetch(() => json({ status: { error_code: 10005, error_message: "plan" } }, 401));
    await expect(new CoinGeckoClient({ plan: "pro", apiKey: "k", fetchImpl: gated }).getTopHolders(MINT)).resolves.toBeNull();
  });
});

describe("supply breakdown by plan", () => {
  it("demo plan skips the call entirely", async () => {
    const fetchImpl = mockFetch(() => json({}));
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl });
    await expect(client.getSupplyBreakdown("orca")).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("pro plan calls it, and degrades to null if the plan does not include it or the coin is unknown", async () => {
    const ok = mockFetch(() => json({ id: "orca", supply_data: {}, non_circulating_wallets: [] }));
    await expect(new CoinGeckoClient({ plan: "pro", apiKey: "k", fetchImpl: ok }).getSupplyBreakdown("orca")).resolves.toMatchObject({ id: "orca" });
    expect(new URL(String(ok.mock.calls[0]![0])).pathname).toBe("/api/v3/coins/orca/supply_breakdown");

    const gated = mockFetch(() => json({ status: { error_code: 10005, error_message: "plan" } }, 401));
    await expect(new CoinGeckoClient({ plan: "pro", apiKey: "k", fetchImpl: gated }).getSupplyBreakdown("orca")).resolves.toBeNull();
    const missing = mockFetch(() => json({ error: "coin not found" }, 404));
    await expect(new CoinGeckoClient({ plan: "pro", apiKey: "k", fetchImpl: missing, maxRetries: 0 }).getSupplyBreakdown("nope")).resolves.toBeNull();
  });

  it("other failures are raised, so the caller can say the list could not be loaded", async () => {
    const broken = mockFetch(() => json({ error: "boom" }, 500));
    await expect(new CoinGeckoClient({ plan: "pro", apiKey: "k", fetchImpl: broken, maxRetries: 0 }).getSupplyBreakdown("orca")).rejects.toBeInstanceOf(CoinGeckoError);
  });
});

describe("tokens/multi", () => {
  it("chunks by the plan's address limit and merges the results", async () => {
    const mints = Array.from({ length: 35 }, (_, i) => `mint${i}`);
    const fetchImpl = mockFetch((url) => {
      const requested = decodeURIComponent(url.pathname.split("/multi/")[1] ?? "").split(",");
      return json({ data: requested.map((m) => ({ id: `solana_${m}`, type: "token", attributes: { address: m } })), included: [] });
    });
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl });
    const res = await client.getTokensMulti(mints);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(res.data).toHaveLength(35);
  });
});
