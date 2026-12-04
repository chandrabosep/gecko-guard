/**
 * Records real API responses for the offline tests. Two sets:
 *
 *   pnpm fixtures:record        -> test/fixtures/http/
 *
 * With COINGECKO_API_KEY set (and COINGECKO_PLAN), it records from the real
 * CoinGecko API. Without a key it falls back to public, keyless sources that
 * return the same JSON shape:
 *   /onchain/*  -> https://api.geckoterminal.com/api/v2/*   (GeckoTerminal public API)
 *   the rest    -> https://api.coingecko.com/api/v3/*       (keyless CoinGecko)
 *
 *   pnpm fixtures:record:pro    -> test/fixtures/http-pro/
 *
 * Needs a Pro/Analyst key (COINGECKO_PLAN=pro). Records the full "explain"
 * sequence, including the Analyst-only top_holders and supply_breakdown
 * calls, for the tokens in PRO_MINTS. The two sets are independent: recording
 * one never touches the other.
 *
 * Responses are stored exactly as received, except /coins/list, which is
 * ~4 MB and is cut down to the symbols the tests use. Nothing is edited by hand.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinIndex } from "../src/coingecko/coinIndex.js";
import { fetchTokenFacts } from "../src/coingecko/tokenFacts.js";
import type { RawCoinListEntry } from "../src/coingecko/types.js";
import { TokenResolver } from "../src/resolve/resolver.js";

const here = dirname(fileURLToPath(import.meta.url));
const proSet = process.argv[2] === "pro";
const outDir = join(here, "..", "test", "fixtures", proSet ? "http-pro" : "http");

const MINTS = {
  bonk: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  // Unlisted "PEPE" whose pool shows millions while the token side is under $100.
  pepeFake: "FapHHLT2Log3nX1RQynuYbTWPx5kwxswaJuYLxiwy8ir",
  // Unlisted "PEPE" with an active mint authority.
  pepeMintable: "PEPEqnuuCDbBC89p1u9vpnP1KQ2oj1xTcQBsjt9X55m",
};
/**
 * Tokens for the Pro set, chosen on 4 Dec 2026 for what their data shows:
 * big wallets the API cannot identify (jup), big wallets CoinGecko's supply
 * breakdown names (orca, trump), and volume that does not fit the money in
 * the pools or the number of wallets trading (pepeFake, jordglob, bluai).
 */
const PRO_MINTS = {
  jup: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  orca: "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE",
  trump: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN",
  pepeFake: MINTS.pepeFake,
  // Unlisted token that was on the trending list on recording day.
  jordglob: "AwkjRLtSeoJ3mjdxATSpkG2z9oW4JP9L9dheqTp2pump",
  // Unlisted token found through pool search: a day's volume from a handful of wallets.
  bluai: "6ZnCkq5t8XG4q42b5JiVvU6hV5cZFaNdSBoFq5E7Vf9q",
};
const KEEP_SYMBOLS = new Set(["pepe", "bonk"]);

if (existsSync(".env")) process.loadEnvFile(".env");
const apiKey = process.env["COINGECKO_API_KEY"]?.trim() || undefined;
const usableKey = apiKey && !apiKey.startsWith("your-") ? apiKey : undefined;
const plan = process.env["COINGECKO_PLAN"] === "pro" ? "pro" : "demo";
// The keyless sources allow only a few calls per minute; a key allows hundreds.
const GAP_MS = usableKey ? 400 : 7_000;

interface Entry {
  request: string;
  file: string;
}
const entries: Entry[] = [];
let queue: Promise<unknown> = Promise.resolve();
let counter = 0;

function slug(pathAndQuery: string): string {
  const name = pathAndQuery
    .replace(/^\/onchain\/networks\/solana\//, "onchain-")
    .replace(/^\/onchain\//, "onchain-")
    .replace(/^\//, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 70);
  return `${String(++counter).padStart(2, "0")}-${name}.json`;
}

const recordingFetch: typeof fetch = (input) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const pathAndQuery = url.pathname.replace(/^\/api\/v3/, "") + url.search;
  const target = usableKey
    ? url.href
    : pathAndQuery.startsWith("/onchain/")
      ? `https://api.geckoterminal.com/api/v2${pathAndQuery.slice("/onchain".length)}`
      : `https://api.coingecko.com/api/v3${pathAndQuery}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (usableKey) headers[plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = usableKey;

  // One request at a time with a gap: the keyless sources allow only a few calls per minute.
  const run = queue.then(async () => {
    const response = await fetch(target, { headers, signal: AbortSignal.timeout(60_000) });
    const text = await response.text();
    console.log(`${response.status} ${pathAndQuery.slice(0, 110)}`);
    if (response.ok && !entries.some((e) => e.request === pathAndQuery)) {
      let body: unknown = JSON.parse(text);
      if (pathAndQuery.startsWith("/coins/list") && Array.isArray(body)) {
        body = (body as RawCoinListEntry[]).filter((c) => KEEP_SYMBOLS.has((c.symbol ?? "").toLowerCase()));
      }
      const file = slug(pathAndQuery);
      writeFileSync(join(outDir, file), `${JSON.stringify(body, null, 1)}\n`);
      entries.push({ request: pathAndQuery, file });
    }
    await new Promise((resolve) => setTimeout(resolve, GAP_MS));
    return new Response(text, { status: response.status, headers: { "content-type": "application/json" } });
  });
  queue = run.catch(() => undefined);
  return run;
};

function newClient(): CoinGeckoClient {
  return new CoinGeckoClient({
    plan,
    apiKey: usableKey,
    fetchImpl: recordingFetch,
    timeoutMs: 300_000,
    maxRetries: 4,
    backoffBaseMs: 15_000,
    maxBackoffMs: 60_000,
  });
}

/** Full "explain" sequence on the Pro plan, including top_holders and supply_breakdown. */
async function recordProSet(): Promise<void> {
  if (!usableKey || plan !== "pro") {
    throw new Error("fixtures:record:pro needs COINGECKO_API_KEY and COINGECKO_PLAN=pro (top_holders and supply_breakdown are Analyst-plan endpoints).");
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const recordedAt = new Date();
  const client = newClient();

  for (const [name, mint] of Object.entries(PRO_MINTS)) {
    const facts = await fetchTokenFacts(client, mint, () => recordedAt);
    const turnover = facts.volume24hUsd !== null && facts.liquidityUsd ? (facts.volume24hUsd / facts.liquidityUsd).toFixed(1) : "?";
    console.log(
      `${name}: ${facts.name} top10=${facts.top10HolderPct} (${facts.top10Source}) nonCirculating=${facts.nonCirculatingHolders?.count ?? 0} ` +
        `volume/liquidity=${turnover} wallets=${facts.trades24h?.uniqueTraders24h ?? "?"} gaps=${facts.dataGaps.length}`,
    );
    if (facts.dataGaps.length > 0) throw new Error(`incomplete recording for ${mint}: ${facts.dataGaps.join(" | ")}`);
  }

  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(
      {
        recordedAt: recordedAt.toISOString(),
        source: "CoinGecko API (pro plan)",
        plan,
        note: "Bodies are stored as received.",
        mints: PRO_MINTS,
        entries,
      },
      null,
      1,
    )}\n`,
  );
  console.log(`Recorded ${entries.length} responses to ${outDir}`);
}

async function main(): Promise<void> {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const recordedAt = new Date();

  const client = newClient();
  const coinIndex = new CoinIndex(() => client.getCoinsList());
  const resolver = new TokenResolver(client, coinIndex, { now: () => recordedAt });

  // 1. Ambiguous ticker: local index + pool search + tokens/multi + token info for the top few.
  const resolution = await resolver.resolve("PEPE");
  if (resolution.kind !== "candidates") throw new Error(`expected candidates for PEPE, got ${resolution.kind}`);
  console.log(`PEPE -> ${resolution.top.facts.mint} (+${resolution.alternatives.length} alternatives)`);

  // 2. Full "explain" sequence for the top PEPE, the fake PEPE, the mintable PEPE, and BONK.
  for (const mint of [resolution.top.facts.mint, MINTS.pepeFake, MINTS.pepeMintable, MINTS.bonk]) {
    const facts = await fetchTokenFacts(client, mint, () => recordedAt);
    console.log(`${mint}: ${facts.name} liquidity=${facts.liquidityUsd} holders=${facts.holderCount} gaps=${facts.dataGaps.length}`);
    if (facts.dataGaps.length > 0) throw new Error(`incomplete recording for ${mint}: ${facts.dataGaps.join(" | ")}`);
  }

  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(
      {
        recordedAt: recordedAt.toISOString(),
        source: usableKey
          ? `CoinGecko API (${plan} plan)`
          : "keyless: GeckoTerminal public API for /onchain/*, keyless CoinGecko API for the rest",
        plan,
        note: "Bodies are stored as received. /coins/list is filtered to the symbols the tests use (pepe, bonk).",
        mints: { ...MINTS, pepeTop: resolution.top.facts.mint },
        entries,
      },
      null,
      1,
    )}\n`,
  );
  console.log(`Recorded ${entries.length} responses to ${outDir}`);
}

(proSet ? recordProSet() : main()).catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
