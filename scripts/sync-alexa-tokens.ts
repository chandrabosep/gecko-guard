/**
 * Regenerates the TOKEN slot values of the Alexa interaction models from the
 * Coingecko API, so that no token name in them is typed by hand.
 *
 *   pnpm alexa:sync-tokens              write en-US.json and en-IN.json
 *   pnpm alexa:sync-tokens --dry-run    fetch and report, write nothing
 *   pnpm alexa:sync-tokens --top=500    take more coins than the default 250
 *
 * Needs COINGECKO_API_KEY (and COINGECKO_PLAN) in .env. Sources:
 *
 *   GET /coins/markets?category=solana-ecosystem   the largest listed coins by market cap
 *   GET /onchain/networks/solana/trending_pools    base tokens of the pools trending now (24h, 6h, 1h)
 *
 * Each token becomes one slot value: its id is the Coingecko coin id, or the
 * mint address for a token Coingecko does not list; the value and synonyms are
 * the ways of saying its name and ticker, worked out by src/alexa/tokenHints.ts.
 * alexa/token-pronunciations.json adds the few spoken forms no rule can derive.
 *
 * Only the TOKEN type is replaced. Intents, samples and the other slot types
 * are left exactly as they are, and values are sorted by id, so the diff of a
 * re-run shows what changed in the data and nothing else.
 *
 * The values are recognition hints. They do not decide what a token is or
 * which one is checked: that is looked up live on every request. After a
 * re-run, paste both files into the Alexa console and build (docs/alexa-setup.md).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSlotValues, COMMAND_WORDS, countForms, isBlockedName, SLOT_FORM_RE, type HintSource, type SlotValue } from "../src/alexa/tokenHints.js";
import { TOKEN_SLOT_TYPE } from "../src/alexa/trending.js";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { baseTokensOfPools } from "../src/coingecko/normalize.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODELS = join(root, "alexa", "skill-package", "interactionModels", "custom");
const PRONUNCIATIONS = join(root, "alexa", "token-pronunciations.json");
const LOCALES = ["en-US", "en-IN"] as const;

const CATEGORY = "solana-ecosystem";
const PAGE_SIZE = 250;
const DEFAULT_TOP = 250;
const MAX_TOP = 1000;
const TRENDING_WINDOWS = ["24h", "6h", "1h"] as const;
/** Trending tokens rank after every listed coin when two tokens would be said the same way. */
const TRENDING_RANK = 100_000;
const SYNONYMS_PER_VALUE = 10;
/** Alexa: an interaction model may be 1.5 MB. */
const MODEL_SIZE_LIMIT = 1.5 * 1024 * 1024;

interface ModelFile {
  interactionModel: {
    languageModel: {
      intents: Array<{ name: string; samples?: string[] }>;
      types: Array<{ name: string; values: SlotValue[] }>;
    };
  };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readTop(args: string[]): number {
  const arg = args.find((a) => a.startsWith("--top="));
  if (!arg) return DEFAULT_TOP;
  const n = Number(arg.slice("--top=".length));
  if (!Number.isInteger(n) || n < 1 || n > MAX_TOP) fail(`--top must be a whole number from 1 to ${MAX_TOP}.`);
  return n;
}

/** Pronunciation aliases by Coingecko id or mint. Every alias must already be in the form Alexa accepts. */
function readAliases(): Map<string, string[]> {
  const parsed = JSON.parse(readFileSync(PRONUNCIATIONS, "utf8")) as { aliases?: Record<string, unknown> };
  const aliases = new Map<string, string[]>();
  for (const [id, list] of Object.entries(parsed.aliases ?? {})) {
    if (!Array.isArray(list) || !list.every((alias): alias is string => typeof alias === "string" && SLOT_FORM_RE.test(alias))) {
      fail(`alexa/token-pronunciations.json: the aliases of "${id}" must be lower-case words, with digits and symbols written out.`);
    }
    aliases.set(id, list);
  }
  return aliases;
}

/** Every literal word of the model's sample utterances: none of them may be a bare token value. */
function sampleWords(model: ModelFile): Set<string> {
  const words = new Set<string>(COMMAND_WORDS);
  for (const intent of model.interactionModel.languageModel.intents) {
    for (const sample of intent.samples ?? []) {
      for (const word of sample.replace(/\{[^}]*\}/g, " ").split(/\s+/)) if (word !== "") words.add(word.replace(/\.$/, ""));
    }
  }
  return words;
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const top = readTop(args);

if (existsSync(".env")) process.loadEnvFile(".env");
const apiKey = process.env["COINGECKO_API_KEY"]?.trim() || undefined;
if (!apiKey || apiKey.startsWith("your-")) fail("COINGECKO_API_KEY is not set. Put your key in .env (see .env.example) and run this again.");
const plan = process.env["COINGECKO_PLAN"]?.trim().toLowerCase() === "pro" ? "pro" : "demo";
const client = new CoinGeckoClient({ plan, apiKey, timeoutMs: 30_000 });

// 1. The largest Solana-ecosystem coins Coingecko lists, by market cap.
const sources = new Map<string, HintSource>();
for (let page = 1; sources.size < top; page++) {
  const coins = await client.getCoinsMarkets(CATEGORY, PAGE_SIZE, page);
  if (!Array.isArray(coins)) fail("coins/markets did not return a list.");
  for (const coin of coins) {
    if (sources.size >= top) break;
    if (typeof coin?.id !== "string" || sources.has(coin.id)) continue;
    sources.set(coin.id, { id: coin.id, symbol: coin.symbol ?? null, name: coin.name ?? null, rank: sources.size });
  }
  if (coins.length < PAGE_SIZE) break;
}
const listedCount = sources.size;
if (listedCount === 0) fail(`coins/markets returned no coins for the ${CATEGORY} category. Nothing was written.`);

// 2. What is trending on Solana right now. Listed tokens keep their coin id; the rest are known by mint.
let trendingNew = 0;
let trendingUnlisted = 0;
for (const window of TRENDING_WINDOWS) {
  for (const token of baseTokensOfPools(await client.getTrendingPools(window))) {
    const id = token.coingeckoCoinId?.trim() || token.mint;
    if (sources.has(id)) continue;
    sources.set(id, { id, symbol: token.symbol, name: token.name, rank: TRENDING_RANK + trendingNew });
    trendingNew++;
    if (id === token.mint) trendingUnlisted++;
  }
}

// 3. Pronunciation aliases, for the tokens that are in this run.
const aliases = readAliases();
const unusedAliases: string[] = [];
for (const [id, list] of aliases) {
  const source = sources.get(id);
  if (source) source.aliases = list;
  else unusedAliases.push(id);
}

// 4. Build the values and put them into both models.
const models = LOCALES.map((locale) => {
  const path = join(MODELS, `${locale}.json`);
  return { locale, path, model: JSON.parse(readFileSync(path, "utf8")) as ModelFile };
});
const first = models[0];
if (!first) fail("No interaction model to update.");
const all = [...sources.values()];
const values = buildSlotValues(all, { reserved: sampleWords(first.model), maxSynonyms: SYNONYMS_PER_VALUE });
if (values.length === 0) fail("No token could be turned into a slot value. Nothing was written.");

let bytes = 0;
for (const { locale, path, model } of models) {
  const type = model.interactionModel.languageModel.types.find((t) => t.name === TOKEN_SLOT_TYPE);
  if (!type) fail(`${locale}.json has no ${TOKEN_SLOT_TYPE} slot type.`);
  type.values = values;
  const text = `${JSON.stringify(model, null, 2)}\n`;
  bytes = Buffer.byteLength(text);
  if (bytes > MODEL_SIZE_LIMIT) fail(`${locale}.json would be ${bytes} bytes, over Alexa's 1.5 MB limit. Use a smaller --top.`);
  if (!dryRun) writeFileSync(path, text);
}

const kept = new Set(values.map((value) => value.id));
const dropped = all.filter((source) => !kept.has(source.id));
const blocked = dropped.filter((source) => isBlockedName(`${source.name ?? ""} ${source.symbol ?? ""}`)).length;
console.log(`Coingecko API (${plan} plan)`);
console.log(`  ${listedCount} coins from coins/markets?category=${CATEGORY}`);
console.log(`  ${trendingNew} more from trending pools (${TRENDING_WINDOWS.join(", ")}): ${trendingNew - trendingUnlisted} listed, ${trendingUnlisted} by mint address`);
console.log(`TOKEN slot type: ${values.length} values, ${countForms(values)} spoken forms in all`);
if (dropped.length > 0) console.log(`  ${dropped.length} left out: ${blocked} by the name filter, ${dropped.length - blocked} with no sayable name left`);
if (unusedAliases.length > 0) console.log(`  pronunciation aliases not used this run (token not in the data): ${unusedAliases.join(", ")}`);
console.log(dryRun ? `Dry run: nothing written. Each model would be ${bytes} bytes.` : `Wrote ${models.map((m) => `${m.locale}.json`).join(" and ")} (${bytes} bytes each).`);
if (!dryRun) console.log("Next: paste both files into the Alexa console JSON Editor and click Build skill for each locale.");
