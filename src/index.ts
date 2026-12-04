import { existsSync } from "node:fs";
import { run } from "@grammyjs/runner";
import { GrammyError } from "grammy";
import { BOT_COMMANDS, createBot } from "./bot/bot.js";
import { CoinGeckoClient } from "./coingecko/client.js";
import { CoinIndex } from "./coingecko/coinIndex.js";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { createLlm } from "./llm/client.js";
import { createLogger } from "./logger.js";
import { TokenResolver } from "./resolve/resolver.js";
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

  // Warm the coin list in the background; the first lookup waits for it if needed.
  void coinIndex.ensureFresh().then((ok) => {
    if (ok) logger.info("CoinGecko coin list loaded", { solanaCoins: coinIndex.solanaCoinCount });
    else logger.warn("CoinGecko coin list could not be loaded yet; will retry on demand");
  });

  const bot = createBot({ token: config.telegram.botToken, guard, logger });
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

  // @grammyjs/runner handles updates concurrently, so one slow lookup does not block other chats.
  const runner = run(bot);
  logger.info(`Bot @${bot.botInfo.username} is running (long polling). Press Ctrl+C to stop.`);

  const stop = () => {
    logger.info("Stopping…");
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
