import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { run } from "@grammyjs/runner";
import { GrammyError } from "grammy";
import { createAgent, createAgentTools, MARKET_LIST_IDS } from "./agent/index.js";
import { EXAMPLE_CANDIDATES, EXAMPLE_CATEGORY, ExampleToken } from "./alexa/example.js";
import { createProgressSender } from "./alexa/progress.js";
import { createAlexaSkill } from "./alexa/skill.js";
import { TrendingEntities } from "./alexa/trending.js";
import { BOT_COMMANDS, createBot } from "./bot/bot.js";
import { TradeDesk } from "./bot/desk.js";
import { createTelegramNotifier } from "./bot/notifier.js";
import { CoinGeckoClient, TTL } from "./coingecko/client.js";
import { CoinIndex } from "./coingecko/coinIndex.js";
import { baseTokensOfPools } from "./coingecko/normalize.js";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { AccountLinker, JsonFileLinkStore } from "./linking/index.js";
import { createLlm } from "./llm/client.js";
import { createLogger } from "./logger.js";
import { TokenResolver } from "./resolve/resolver.js";
import { createHttpApp, listen } from "./server.js";
import { GeckoGuard } from "./service.js";
import { JupiterClient } from "./solana/jupiter.js";
import { SolanaRpc } from "./solana/rpc.js";
import { TradeService } from "./trade/service.js";
import { WalletConnector } from "./wallet/connect.js";
import { PortfolioService } from "./wallet/portfolio.js";
import { JsonFileWalletStore } from "./wallet/store.js";
import { createWalletRouter } from "./web/walletPages.js";

const MARKET_LISTS_TTL_MS = TTL.markets;

async function main(): Promise<void> {
  // Load .env for local runs. In Docker the variables come from env_file.
  if (existsSync(".env")) process.loadEnvFile(".env");

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Configuration problem: ${err.message}\nCopy .env.example to .env and fill it in.`);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  logger.info("Gecko Guard starting", describeConfig(config));
  if (!config.coingecko.apiKey) {
    logger.warn("COINGECKO_API_KEY is not set. Most token endpoints reject requests without a key, so checks will fail until you add one.");
  }

  const client = new CoinGeckoClient({
    plan: config.coingecko.plan,
    apiKey: config.coingecko.apiKey,
    onRetry: (info) => logger.warn("Coingecko retry", info),
  });
  const coinIndex = new CoinIndex(() => client.getCoinsList());
  const resolver = new TokenResolver(client, coinIndex);
  const llm = createLlm(config.anthropic);
  const guard = new GeckoGuard({ client, resolver, llm, logger });

  // Wallets, portfolio and trades. Non-custodial: the only thing kept about a wallet is its public address
  // (DATA_DIR/wallets.json), and no key that could move funds exists anywhere in this process.
  const walletStore = new JsonFileWalletStore(config.dataDir, (message) => logger.warn(`wallet store: ${message}`));
  await walletStore.load();
  const rpc = new SolanaRpc({ url: config.solana.rpcUrl });
  const jupiter = new JupiterClient({ apiKey: config.jupiter.apiKey });
  const portfolio = new PortfolioService({
    client,
    rpc,
    assess: (mint) => guard.assess(mint),
    onProblem: (what, message) => logger.warn(`portfolio: ${what} failed`, { message }),
  });
  // The connect and sign pages need a public https address. Without one, watch-only wallets and the portfolio still work.
  const publicBaseUrl = config.http.publicBaseUrl;
  const connector = publicBaseUrl ? new WalletConnector({ store: walletStore, publicBaseUrl }) : null;
  const trades = publicBaseUrl
    ? new TradeService({
        guard,
        client,
        jupiter,
        rpc,
        wallets: walletStore,
        limits: { maxTradeUsd: config.trading.maxTradeUsd, maxSlippageBps: config.trading.maxSlippageBps, maxPriceImpactPct: config.trading.maxPriceImpactPct },
        logger,
      })
    : null;
  const desk = new TradeDesk({ wallets: walletStore, portfolio, connector, trades, bannerBaseUrl: config.http.assetBaseUrl, logger });
  if (!publicBaseUrl) {
    logger.warn("PUBLIC_BASE_URL is not set, so wallets cannot be connected and trades cannot be approved. Set it to your https tunnel or host address.");
  }
  if (rpc.usesPublicEndpoint) {
    logger.warn("SOLANA_RPC_URL is not set: using the public Solana endpoint, which is rate-limited. A free Helius key is enough.");
  }

  // "Ask anything": Claude with Coingecko tools. Null without an Anthropic key; both front-ends then keep to token checks.
  // Its wallet tools go through the desk, which can show a portfolio and put a trade card in the chat. It cannot execute one.
  const agent = createAgent({
    llm,
    tools: createAgentTools({ guard, client, wallet: desk, onError: (tool, message) => logger.warn(`agent tool ${tool} failed`, { message }) }),
    logger,
  });

  // Paid plan: say once how much of the month's Coingecko allowance is left, so running low is seen before checks start failing.
  if (client.supportsAnalystData && config.coingecko.apiKey) {
    void client
      .getKeyUsage()
      .then((usage) => {
        if (!usage) return;
        const left = usage.current_remaining_monthly_calls ?? null;
        const total = usage.monthly_call_credit ?? null;
        const info = { plan: usage.plan ?? "unknown", callsPerMinute: usage.rate_limit_request_per_minute ?? null, usedThisMonth: usage.current_total_monthly_calls ?? null, leftThisMonth: left, monthlyAllowance: total };
        if (left !== null && total !== null && total > 0 && left / total < 0.1) logger.warn("Coingecko API allowance is nearly used up", info);
        else logger.info("Coingecko API allowance", info);
      })
      .catch((err: unknown) => logger.warn("Coingecko API allowance could not be read", { message: err instanceof Error ? err.message : String(err) }));
  }

  // Warm the coin list in the background; the first lookup waits for it if needed.
  void coinIndex.ensureFresh().then((ok) => {
    if (ok) logger.info("Coingecko coin list loaded", { solanaCoins: coinIndex.solanaCoinCount });
    else logger.warn("Coingecko coin list could not be loaded yet; will retry on demand");
  });

  // Alexa accounts are tied to Telegram chats with a pairing code; the links survive restarts in DATA_DIR.
  const linkStore = new JsonFileLinkStore(config.dataDir, (message) => logger.warn(`link store: ${message}`));
  await linkStore.load();
  const linker = new AccountLinker(linkStore);

  // createBot hands the desk the bot's API, which is how trade cards and results reach a chat.
  const bot = createBot({ token: config.telegram.botToken, guard, logger, linker, agent, desk, bannerBaseUrl: config.http.assetBaseUrl });
  try {
    await bot.init();
  } catch (err) {
    if (err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404)) {
      console.error("Telegram rejected TELEGRAM_BOT_TOKEN. Copy the token from @BotFather into .env and try again.");
      process.exit(1);
    }
    throw err;
  }
  // Long polling and webhooks are mutually exclusive.
  await bot.api.deleteWebhook();
  await bot.api.setMyCommands([...BOT_COMMANDS]).catch((err: unknown) => {
    logger.warn("could not set bot commands", { error: err instanceof Error ? err.message : String(err) });
  });

  // Tokens trending on Solana today, handed to Alexa as dynamic entities so their names are recognised without a
  // model rebuild. Warmed now and refreshed in the background; a voice response never waits for it.
  const trending = config.alexa.dynamicEntities
    ? new TrendingEntities({ fetchTokens: async () => baseTokensOfPools(await client.getTrendingPools("24h")), logger })
    : null;
  void trending?.refresh();

  // The coin lists behind "top Solana AI tokens" and "biggest movers" are kept warm: a cold one can take
  // seconds, which a spoken answer does not have. They are refetched just after the client's cache lets go of them.
  if (agent) {
    const warmLists = () => void Promise.allSettled(MARKET_LIST_IDS.map((id) => client.getCoinsMarkets(id, 250)));
    warmLists();
    setInterval(warmLists, MARKET_LISTS_TTL_MS + 5_000).unref();
  }

  // The token named in the skill's hints ("for example: is … safe?") comes from Coingecko too, never from the code.
  const exampleToken = new ExampleToken({ fetchCoins: () => client.getCoinsMarkets(EXAMPLE_CATEGORY, EXAMPLE_CANDIDATES), logger });
  void exampleToken.refresh();

  // Alexa voice front-end: same service, same process. It reaches the phone through the bot.
  const skill = createAlexaSkill({
    guard,
    agent,
    linker,
    phone: createTelegramNotifier(bot.api, desk, config.http.assetBaseUrl),
    tickerOf: (coinId) => coinIndex.symbolOf(coinId),
    trending,
    logger,
    skillId: config.alexa.skillId,
    botUsername: bot.botInfo.username,
    assetBaseUrl: config.http.assetBaseUrl,
    progress: createProgressSender(),
    exampleTokens: () => exampleToken.names(),
  });
  const walletPages =
    connector && trades
      ? createWalletRouter({
          connector,
          trades,
          onCancelled: (plan) => desk.cardCancelled(plan),
          botUsername: bot.botInfo.username,
          strictCsp: config.trading.strictCsp,
          logger,
        })
      : null;
  const app = createHttpApp({ skill, verifySignature: config.alexa.verifySignature, skillId: config.alexa.skillId, walletPages, logger });
  let server: Server | null = null;
  try {
    server = await listen(app, config.http.port);
    server.on("error", (err) => logger.error(`HTTP server error: ${err.message}`));
    logger.info(`HTTP server listening on port ${config.http.port} (POST /alexa, GET /healthz${walletPages ? ", wallet pages under /w" : ""})`);
    if (!config.trading.strictCsp) logger.warn("WALLET_PAGES_CSP=false: the wallet pages are served without a Content-Security-Policy. Use this for diagnosis only.");
    if (!config.alexa.verifySignature) {
      logger.warn("ALEXA_VERIFY_SIGNATURE=false: /alexa accepts unsigned requests. Use this for local tests only, never on a public URL.");
    }
    if (!config.alexa.skillId) {
      logger.warn("ALEXA_SKILL_ID is not set, so /alexa answers requests from any Alexa skill. Set it once you have created the skill.");
    }
  } catch (err) {
    // The Telegram bot does not need the port, so keep it running.
    const code = (err as NodeJS.ErrnoException).code;
    const why = code === "EADDRINUSE" ? `port ${config.http.port} is already in use (set PORT to another one)` : err instanceof Error ? err.message : String(err);
    logger.error(`HTTP server could not start: ${why}. The Alexa skill is unavailable; the Telegram bot keeps running.`);
  }

  // @grammyjs/runner handles updates concurrently, so one slow lookup does not block other chats.
  const runner = run(bot);
  logger.info(`Bot @${bot.botInfo.username} is running (long polling). Press Ctrl+C to stop.`);

  const stop = () => {
    logger.info("Stopping…");
    if (server?.listening) server.close();
    if (runner.isRunning()) void runner.stop();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await runner.task();
}

main().catch((err: unknown) => {
  // Telegram errors can echo the request URL, which contains the bot token: print the message only.
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Fatal: ${message.replace(/bot\d+:[\w-]+/g, "bot<redacted>")}`);
  process.exit(1);
});
