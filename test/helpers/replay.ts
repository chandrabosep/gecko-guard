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
 *
 * Two recorded sets exist (see test/fixtures/README.md):
 *   "http"      the default: ticker disambiguation plus four tokens, keyless sources
 *   "http-pro"  six tokens on the Pro plan, with top_holders and supply_breakdown
 */

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = join(here, "..", "fixtures");

export type FixtureSet = "http" | "http-pro";

export interface Manifest<M = { bonk: string; pepeFake: string; pepeMintable: string; pepeTop: string }> {
  recordedAt: string;
  source: string;
  plan: "demo" | "pro";
  mints: M;
  entries: Array<{ request: string; file: string }>;
}

export type ProMints = { jup: string; orca: string; trump: string; pepeFake: string; jordglob: string; bluai: string };

export function readFixture<T = unknown>(relativePath: string): T {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, relativePath), "utf8")) as T;
}

export const manifest = readFixture<Manifest>("http/manifest.json");
export const MINTS = manifest.mints;
export const RECORDED_AT = new Date(manifest.recordedAt);

/** The set recorded on the Pro plan. */
export const proManifest = readFixture<Manifest<ProMints>>("http-pro/manifest.json");
export const PRO_MINTS = proManifest.mints;
export const PRO_RECORDED_AT = new Date(proManifest.recordedAt);

function manifestOf(set: FixtureSet): Manifest<unknown> {
  return set === "http-pro" ? proManifest : manifest;
}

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

export function createReplay(set: FixtureSet = "http"): Replay {
  const bodies = new Map<string, string>();
  for (const entry of manifestOf(set).entries) bodies.set(entry.request, readFileSync(join(FIXTURES_DIR, set, entry.file), "utf8"));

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
export function createReplayStack(set: FixtureSet = "http") {
  const replay = createReplay(set);
  const recorded = manifestOf(set);
  const recordedAt = new Date(recorded.recordedAt);
  const client = new CoinGeckoClient({
    plan: recorded.plan,
    apiKey: "test-key-not-real",
    fetchImpl: replay.fetchImpl,
    maxRetries: 0,
  });
  const coinIndex = new CoinIndex(() => client.getCoinsList(), { now: () => recordedAt.getTime() });
  const resolver = new TokenResolver(client, coinIndex, { now: () => recordedAt });
  return { replay, client, coinIndex, resolver, now: () => recordedAt };
}
