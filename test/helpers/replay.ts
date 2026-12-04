import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient } from "../../src/coingecko/client.js";
import { CoinIndex } from "../../src/coingecko/coinIndex.js";
import { TokenResolver } from "../../src/resolve/resolver.js";

/**
 * Replays the HTTP responses recorded by scripts/record-fixtures.ts, so the
 * client, normalizer, resolver and risk engine run against real API data
 * without any network access.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = join(here, "..", "fixtures");
const HTTP_DIR = join(FIXTURES_DIR, "http");

export interface Manifest {
  recordedAt: string;
  source: string;
  plan: "demo" | "pro";
  mints: { bonk: string; pepeFake: string; pepeMintable: string; pepeTop: string };
  entries: Array<{ request: string; file: string }>;
}

export function readFixture<T = unknown>(relativePath: string): T {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, relativePath), "utf8")) as T;
}

export const manifest = readFixture<Manifest>("http/manifest.json");
export const MINTS = manifest.mints;
export const RECORDED_AT = new Date(manifest.recordedAt);

function requestKey(url: URL): string {
  return url.pathname.replace(/^\/api\/v3/, "") + url.search;
}

export interface Replay {
  fetchImpl: typeof fetch;
  /** Every request made, as path + query. */
  calls: string[];
  /** Requests that had no recorded response (tests assert this stays empty). */
  misses: string[];
  /** Headers of the last request. */
  lastHeaders: Record<string, string>;
}

export function createReplay(): Replay {
  const bodies = new Map<string, string>();
  for (const entry of manifest.entries) bodies.set(entry.request, readFileSync(join(HTTP_DIR, entry.file), "utf8"));

  const replay: Replay = {
    calls: [],
    misses: [],
    lastHeaders: {},
    fetchImpl: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const key = requestKey(url);
      replay.calls.push(key);
      replay.lastHeaders = { ...(init?.headers as Record<string, string> | undefined) };
      const body = bodies.get(key);
      if (body === undefined) {
        replay.misses.push(key);
        return new Response(JSON.stringify({ error: `no recorded response for ${key}` }), { status: 500 });
      }
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  return replay;
}

/** Client + index + resolver wired to the recorded responses, with the clock frozen at recording time. */
export function createReplayStack() {
  const replay = createReplay();
  const client = new CoinGeckoClient({
    plan: manifest.plan,
    apiKey: "test-key-not-real",
    fetchImpl: replay.fetchImpl,
    maxRetries: 0,
  });
  const coinIndex = new CoinIndex(() => client.getCoinsList(), { now: () => RECORDED_AT.getTime() });
  const resolver = new TokenResolver(client, coinIndex, { now: () => RECORDED_AT });
  return { replay, client, coinIndex, resolver, now: () => RECORDED_AT };
}
