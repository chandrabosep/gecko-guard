/**
 * A live dry check of the trading path, with nothing signed and nothing sent.
 *
 *   pnpm trade:dry-check
 *   pnpm trade:dry-check "buy 500 rupees of BONK"
 *   pnpm trade:dry-check "sell half my BONK" <wallet address>
 *
 * It runs the same code a real trade card runs, against the real services:
 *   - CoinGecko API   the token check, and the SOL price that turns rupees or dollars into SOL
 *   - Jupiter         a live /order quote, with a transaction built for the wallet
 *   - a Solana RPC    balances (for a sale)
 *
 * The wallet is a public address this script has no key for, so the transaction
 * Jupiter builds cannot be signed here. /execute is never called. The script
 * stops where the user's wallet app would take over.
 *
 * Reads COINGECKO_API_KEY, COINGECKO_PLAN, SOLANA_RPC_URL, JUPITER_API_KEY and
 * the MAX_* limits from .env. Prints no key.
 */
import { existsSync } from "node:fs";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { CoinIndex } from "../src/coingecko/coinIndex.js";
import { loadConfig } from "../src/config.js";
import { parseIntentRegex } from "../src/llm/intentRegex.js";
import { TokenResolver } from "../src/resolve/resolver.js";
import { GeckoGuard } from "../src/service.js";
import { decodePublicKey } from "../src/solana/base58.js";
import { JupiterClient } from "../src/solana/jupiter.js";
import { SolanaRpc } from "../src/solana/rpc.js";
import { parseTransaction } from "../src/solana/tx.js";
import { orderFailureText, refusalText, riskSummary, tradeRows, tradeTitle } from "../src/trade/describe.js";
import { tradeRequestFromIntent } from "../src/trade/request.js";
import { TradeService } from "../src/trade/service.js";
import { MemoryWalletStore } from "../src/wallet/store.js";

/** A large, well-known exchange wallet. Public address only: it is used as the "taker" so Jupiter builds a real transaction. */
const DEFAULT_WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const CHAT = 1;

async function main(): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");
  // The bot token is not needed here; a placeholder keeps the shared config loader happy.
  const config = loadConfig({ ...process.env, TELEGRAM_BOT_TOKEN: process.env["TELEGRAM_BOT_TOKEN"] || "0:dry-check" });

  const text = process.argv[2] ?? "buy 500 rupees of BONK";
  const address = process.argv[3] ?? DEFAULT_WALLET;
  if (!decodePublicKey(address)) throw new Error("The second argument must be a Solana wallet address.");
  const request = tradeRequestFromIntent(parseIntentRegex(text), text);
  if (!request) throw new Error(`"${text}" is not a buy or sell order. Try: "buy 500 rupees of BONK".`);

  const client = new CoinGeckoClient({ plan: config.coingecko.plan, apiKey: config.coingecko.apiKey });
  const guard = new GeckoGuard({ client, resolver: new TokenResolver(client, new CoinIndex(() => client.getCoinsList())), llm: null });
  const rpc = new SolanaRpc({ url: config.solana.rpcUrl });
  const jupiter = new JupiterClient({ apiKey: config.jupiter.apiKey });
  const wallets = new MemoryWalletStore();
  // "signed" only so the service will quote for it. Nothing here can sign for this address.
  await wallets.set({ chatId: CHAT, address, mode: "signed", linkedAt: new Date().toISOString() });
  const limits = { maxTradeUsd: config.trading.maxTradeUsd, maxSlippageBps: config.trading.maxSlippageBps, maxPriceImpactPct: config.trading.maxPriceImpactPct };
  const trades = new TradeService({ guard, client, jupiter, rpc, wallets, limits });

  console.log(`Order:   ${text}`);
  console.log(`Wallet:  ${address} (public address, no key)`);
  console.log(
    `Sources: CoinGecko API (${config.coingecko.plan} plan), Jupiter Swap API V2 (${jupiter.hasApiKey ? "with" : "without"} a key), Solana RPC (${rpc.usesPublicEndpoint ? "public endpoint" : "custom"})`,
  );
  console.log(`Limits:  $${limits.maxTradeUsd} per trade, ${limits.maxSlippageBps / 100}% slippage, ${limits.maxPriceImpactPct}% price impact\n`);

  const simple = await client.getSimplePrice(["solana", "usd-coin"], ["usd", "inr"]);
  console.log(
    `CoinGecko /simple/price: 1 SOL = $${simple["solana"]?.["usd"]} = ₹${simple["solana"]?.["inr"]}, 1 USDC = $${simple["usd-coin"]?.["usd"]} = ₹${simple["usd-coin"]?.["inr"]}\n`,
  );

  const started = Date.now();
  const prepared = await trades.prepare(CHAT, request);
  if (prepared.kind === "refused") {
    console.log(`Not prepared (${prepared.refusal.code}): ${refusalText(prepared.refusal, request.side, limits)}`);
    return;
  }
  if (prepared.kind !== "card") throw new Error("unexpected outcome");
  const { plan } = prepared;
  console.log(`--- Trade card: ${tradeTitle(plan)} (${((Date.now() - started) / 1000).toFixed(1)} s) ---`);
  for (const row of tradeRows(plan)) console.log(`${row.label}: ${row.value}${row.note ? `\n    ${row.note}` : ""}`);
  const risk = riskSummary(plan);
  console.log(risk ? `Risk check: ${risk.emoji} ${risk.label}. ${risk.headline}` : "Risk check: not applicable (SOL)");
  if (plan.riskAckRequired) console.log("  -> high risk: the approve button is withheld until the user taps “I understand the risk”.");
  console.log(`Contract address: ${plan.target.mint}`);
  console.log(`Exact input: ${plan.amountRaw} raw units of ${plan.input.symbol} (${plan.input.decimals} decimals)`);
  console.log(`CoinGecko value: ${plan.estimateUsd === null ? "unknown" : `$${plan.estimateUsd.toFixed(4)}`}\n`);

  // What the sign page asks for when the user taps "approve": a fresh order for the wallet.
  if (plan.riskAckRequired) trades.acknowledgeRisk(CHAT, plan.id);
  const fresh = await trades.order(plan.token, address);
  if (!fresh.ok) {
    console.log(`Fresh order refused (${fresh.code}): ${orderFailureText(fresh.code, fresh.plan, fresh.refusal, limits)}`);
    return;
  }
  const tx = parseTransaction(Buffer.from(fresh.transaction, "base64"));
  console.log("--- Fresh order at approval time ---");
  console.log(`Receive (estimate): ${tradeRows(plan, fresh.quote)[1]?.value}   price moved since the card: ${fresh.moved ? "yes" : "no"}`);
  console.log(`Unsigned transaction from Jupiter: ${Buffer.from(fresh.transaction, "base64").length} bytes, version ${tx.version}, ${tx.numRequiredSignatures} required signer(s)`);
  console.log(`Signer is the wallet: ${tx.signers[0] === address}   signed: no (this script has no key)   valid until block ${plan.liveOrder?.lastValidBlockHeight ?? "unknown"}`);
  console.log("\nStopped here. Nothing was signed, /execute was not called, and nothing was sent to the network.");
}

main().catch((err: unknown) => {
  console.error(`Dry check failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
