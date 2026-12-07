# Gecko Guard

![An Echo and an Echo Show. The screen shows Gecko Guard's rating for Jupiter: Looks okay.](web/site/img/og.jpg)

**Your Alexa, now your Solana assistant.** Ask it in your own words, out loud or in Telegram, whether a token is safe, what's trending, how a coin has done this week or what's in your wallet, and it answers in plain English from live Coingecko API data. It can also line up a trade for you to approve.

**[Website](https://gecko-guard.onrender.com)** · **[Telegram bot](https://telegram.me/gecko_guard_bot)** · **[Try it on Alexa](docs/alexa-setup.md)**

Built for *Long Tail: a Coingecko API Hackathon on Solana*, Consumer Apps track.

## What you can ask

Out loud to Alexa, or typed in Telegram.

| Ask | What you get |
|---|---|
| "Is Bonk safe?" | 🟢 Looks okay, 🟡 Be careful or 🔴 High risk, with the reasons and the numbers behind them. |
| "Tell me about Pepe" | Many tokens share a name. It picks the most established one, shows its contract address and lists the look-alikes. |
| "What's trending on Solana?" | Today's trending tokens, with a reminder that trending is not the same as safe. |
| "Find the top 3 Solana AI tokens" | The biggest coins of a kind: AI, meme, DeFi and more. |
| "Compare BONK and WIF" | Both checked, side by side. |
| "How has Jupiter done this week?" | The week's change, high and low. |
| "Are whales buying Jupiter?" | The day's big buys against big sells, and the largest trades. |
| "Any news on Jupiter?" | Recent headlines and Coingecko's own summaries. |
| "What's new on Solana today?" | Tokens that just started trading, with a plain warning. |
| "How is the market feeling?" | The fear and greed index, now and a month ago. |
| "What is a rug pull?" | A plain explanation, no jargon. |
| "What's in my wallet?" | Your total, your biggest holdings and whether you are up or down, once you connect Phantom or Solflare. |
| "Buy $5 of Bonk" | A trade request on your phone. You approve it in your own wallet app; Gecko Guard never holds a key. |
| "Send that to my Telegram" | The full written answer to whatever you just asked Alexa. |

Any Echo says the answer, and an Echo Show also shows a card.

| A rating on an Echo Show | Trending on Solana | Linking Telegram |
|---|---|---|
| ![Jupiter, rated Looks okay, with price, liquidity, volume and three reasons](web/site/img/screen-verdict.webp) | ![Five trending Solana tokens with price and 24-hour change](web/site/img/screen-trending.webp) | ![An Echo Show with a pairing code and a QR code](web/site/img/device-show.webp) |

## Try it

- **Telegram:** open [@gecko_guard_bot](https://telegram.me/gecko_guard_bot) and send `BONK`, `is WIF safe?`, `/check PEPE` or any Solana token address.
- **Alexa:** the skill is in beta, so you run your own copy: start the app, then paste the skill's model into your Alexa developer console. Steps are in [docs/alexa-setup.md](docs/alexa-setup.md).

## Run it yourself

| Variable | Where to get it | Required |
|---|---|---|
| `COINGECKO_API_KEY` and `COINGECKO_PLAN` | [Coingecko API](https://www.coingecko.com/en/api/pricing). `demo` for a free Demo key, `pro` for a paid or hackathon Analyst key | yes |
| `TELEGRAM_BOT_TOKEN` | Message [@BotFather](https://telegram.me/BotFather) on Telegram and send `/newbot` | yes |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com/). Without it the bot answers token checks only | no |

```bash
cp .env.example .env      # then fill in your keys
docker compose up --build
```

Or with Node 22+ and pnpm 10:

```bash
pnpm install
pnpm dev
```

Open your bot in Telegram and send `/start`. The bot uses long polling, so token checks and questions need no public address.

Two features need one: the Alexa skill ([docs/alexa-setup.md](docs/alexa-setup.md)), and wallets and trading, which need `PUBLIC_BASE_URL` ([docs/trading.md](docs/trading.md)). Every setting is described in [`.env.example`](.env.example).

```bash
pnpm test          # unit and replay tests, no network or keys needed
pnpm typecheck
```

## How Coingecko API is used

Every number in the bot and the skill comes from the Coingecko API. Nothing is hard-coded or estimated: a missing value is reported as unknown.

| What it needs | Endpoint |
|---|---|
| Tokens that match a name or ticker | `/coins/list`, `/onchain/search/pools`, `/onchain/networks/solana/tokens/multi/{mints}` |
| Price, liquidity and volume | `/onchain/networks/solana/tokens/{mint}` |
| Who can mint or freeze it, holder count | `/onchain/networks/solana/tokens/{mint}/info` |
| What the biggest wallets hold | `/onchain/networks/solana/tokens/{mint}/top_holders`, `/coins/{id}/supply_breakdown` |
| Whether holders are joining or leaving | `/onchain/networks/solana/tokens/{mint}/holders_chart` |
| How long it has traded, and who trades it | `/onchain/networks/solana/tokens/{mint}/pools` |
| Warning notices and rank | `/coins/{id}` |
| What's trending | `/onchain/networks/solana/trending_pools` |
| Price history | `/onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe}` |
| Top coins and biggest movers | `/coins/markets?category=…` |
| Big trades and the wallets that won most | `/onchain/networks/solana/tokens/{mint}/trades`, `/top_traders` |
| Tokens that just started trading | `/onchain/pools/megafilter` |
| News and the market's mood | `/news`, `/insights`, `/global`, `/global/fear_and_greed_chart` |
| What a wallet holds, paid and traded | `/onchain/wallets/{address}/balances`, `/pnl`, `/onchain/networks/solana/wallets/{address}/trades` |
| Turning dollars into SOL for a trade | `/simple/price` |

- **The rating is not a guess.** Fixed rules in `src/risk/` turn those fields into green, yellow or red, and every reason names the field it came from.
- **Claude only puts it into words.** An answer is rejected if it contains a number that was not in the Coingecko data fetched for it, or a rating the rules did not give.
- **Alexa's vocabulary comes from the API too.** The token names she listens for are generated from the largest Solana coins and today's trending pools.

The full list, with what is taken from each endpoint, is in [docs/coingecko-api.md](docs/coingecko-api.md).

The risk rating is Gecko Guard's own analysis. It is not a Coingecko rating and not financial advice.

Data: Powered by [Coingecko API](https://www.coingecko.com/en/api/)

## How Solana is used

Everything happens on Solana mainnet.

- **Token checks.** Every token is looked up by its mint address. The checks are the ones that matter for an SPL token: mint authority, freeze authority, holder concentration, pool liquidity and age.
- **Wallet connect.** You connect Phantom or Solflare by signing a message (`signMessage`, Ed25519). No transaction, no fee, and the server keeps only the public address.
- **Balances.** From Coingecko's wallet endpoint, or from a Solana RPC node for both the Token and Token-2022 programs.
- **Swaps.** Jupiter Swap API V2 builds the transaction for your wallet, your wallet signs it, and it lands on mainnet. The server builds no transaction, holds no key and signs nothing.

Details are in [docs/solana.md](docs/solana.md).

## Safety

- **No keys.** The bot and the skill hold no wallet key and cannot move funds.
- **You approve every trade** in your own wallet app, after it shows what leaves and what arrives.
- **Small limits.** Trades are real, on mainnet, and capped at $50 each by default, with price-impact and slippage limits.
- **A risk check before every buy.** A high-risk token needs an explicit "I understand the risk" first.
- **Voice can't spend.** Anyone can talk to a speaker, so Alexa can only send a trade request to your linked phone.
- **A green rating is not a promise.** It means no major warning signs in the data that was checked.

## Status

Token checks, look-alike handling, free-form questions, wallet connection, portfolio and trading work in Telegram and through the Alexa skill. The wallet approval step is covered by automated tests and a headless-browser run with a stand-in wallet, but has not been run on a real phone yet: [docs/trading.md](docs/trading.md#what-has-been-tested-and-what-has-not) says exactly what is and is not tested. The Alexa skill is in beta, not in the Alexa store.

## More

| Read | For |
|---|---|
| [docs/alexa-setup.md](docs/alexa-setup.md) | Setting the skill up on your own Alexa |
| [docs/alexa-reference.md](docs/alexa-reference.md) | How the skill listens and answers, token names, screen cards |
| [docs/ask-anything.md](docs/ask-anything.md) | The question-answering agent, its tools and its guards |
| [docs/trading.md](docs/trading.md) | Wallets, portfolio and trading: the flow, the limits, the tests |
| [docs/coingecko-api.md](docs/coingecko-api.md) | Every Coingecko endpoint and what is taken from it |
| [docs/solana.md](docs/solana.md) | Signing, Jupiter and wallet apps in detail |
| [docs/project-layout.md](docs/project-layout.md) | Where the code is |
