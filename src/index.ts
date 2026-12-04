import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { run } from "@grammyjs/runner";
import { GrammyError } from "grammy";
import { createAgent, createAgentTools } from "./agent/index.js";
import { createAlexaSkill } from "./alexa/skill.js";
import { TrendingEntities } from "./alexa/trending.js";
import { BOT_COMMANDS, createBot } from "./bot/bot.js";
import { createTelegramNotifier } from "./bot/notifier.js";
import { CoinGeckoClient } from "./coingecko/client.js";
import { CoinIndex } from "./coingecko/coinIndex.js";
import { baseTokensOfPools } from "./coingecko/normalize.js";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { AccountLinker, JsonFileLinkStore } from "./linking/index.js";
import { createLlm } from "./llm/client.js";
import { createLogger } from "./logger.js";
import { TokenResolver } from "./resolve/resolver.js";
import { createHttpApp, listen } from "./server.js";
import { GeckoGuard } from "./service.js";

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
    onRetry: (info) => logger.warn("CoinGecko retry", info),
  });
  const coinIndex = new CoinIndex(() => client.getCoinsList());
  const resolver = new TokenResolver(client, coinIndex);
  const llm = createLlm(config.anthropic);
  const guard = new GeckoGuard({ client, resolver, llm, logger });
  // "Ask anything": Claude with CoinGecko tools. Null without an Anthropic key; both front-ends then keep to token checks.
  const agent = createAgent({
    llm,
    tools: createAgentTools({ guard, client, onError: (tool, message) => logger.warn(`agent tool ${tool} failed`, { message }) }),
    logger,
  });

  // Warm the coin list in the background; the first lookup waits for it if needed.
  void coinIndex.ensureFresh().then((ok) => {
    if (ok) logger.info("CoinGecko coin list loaded", { solanaCoins: coinIndex.solanaCoinCount });
    else logger.warn("CoinGecko coin list could not be loaded yet; will retry on demand");
  });

  // Alexa accounts are tied to Telegram chats with a pairing code; the links survive restarts in DATA_DIR.
  const linkStore = new JsonFileLinkStore(config.dataDir, (message) => logger.warn(`link store: ${message}`));
  await linkStore.load();
  const linker = new AccountLinker(linkStore);

  const bot = createBot({ token: config.telegram.botToken, guard, logger, linker, agent });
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

  // Alexa voice front-end: same service, same process. It reaches the phone through the bot.
  const skill = createAlexaSkill({
    guard,
    agent,
    linker,
    phone: createTelegramNotifier(bot.api),
    tickerOf: (coinId) => coinIndex.symbolOf(coinId),
    trending,
    logger,
    skillId: config.alexa.skillId,
    botUsername: bot.botInfo.username,
  });
  const app = createHttpApp({ skill, verifySignature: config.alexa.verifySignature, skillId: config.alexa.skillId, logger });
  let server: Server | null = null;
  try {
    server = await listen(app, config.http.port);
    server.on("error", (err) => logger.error(`HTTP server error: ${err.message}`));
    logger.info(`HTTP server listening on port ${config.http.port} (POST /alexa, GET /healthz)`);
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
