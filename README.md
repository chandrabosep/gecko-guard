# Gecko Guard

A Telegram bot that tells someone new to crypto, in plain English, how risky a Solana token looks.

Ask about a token by name, ticker or contract address. You get a 🟢 / 🟡 / 🔴 verdict, a short explanation, and the numbers behind it. Lots of tokens share a name, so for a ticker like `PEPE` the bot picks the most established one, shows its contract address, and lists the look-alikes.

Built for *Long Tail: a CoinGecko API Hackathon on Solana* (Consumer track).

> **Status: Phase 1.** Token checks and ticker disambiguation work. Buying and selling (Jupiter), the Alexa voice front-end and Squads multisig are later phases and are not in this code yet.

## Quick start

You need three things (the third is optional):

| Variable | Where to get it | Required |
|---|---|---|
| `COINGECKO_API_KEY` + `COINGECKO_PLAN` | [CoinGecko API](https://www.coingecko.com/en/api/pricing). Use `demo` for a free Demo key, `pro` for a paid or hackathon Analyst key | yes |
| `TELEGRAM_BOT_TOKEN` | Message [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot` | yes |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com/) | no |

Without `ANTHROPIC_API_KEY` the bot still works: it uses a regex intent parser and a template explanation instead of Claude.

### With Docker

```bash
cp .env.example .env      # then fill in your keys
docker compose up --build
```

### With Node

Needs Node 22+ and pnpm 10.

```bash
cp .env.example .env      # then fill in your keys
pnpm install
pnpm dev                  # run with reload
# or
pnpm start                # build, then run
```

The bot uses long polling, so there is no public URL, port or tunnel to set up. Open your bot in Telegram and send `/start`.

### Try it

- `BONK`
- `is WIF safe?`
- `/check PEPE` (several tokens share this name; tap **Show other tokens with this name**)
- paste any Solana token address

### Checks

```bash
pnpm test        # unit + replay tests, no network or keys needed
pnpm typecheck
```

## How CoinGecko API is used

All token data in the bot comes from the CoinGecko API. Nothing is hard-coded and nothing is estimated: if a value is missing the bot says "unknown".

| Step | Endpoint | What the bot takes from it |
|---|---|---|
| Find CoinGecko-listed coins for a ticker | `GET /coins/list?include_platform=true` (cached for a day) | which listed coins have a Solana mint and match the ticker or name; how many share the ticker on other chains |
| Find unlisted tokens with the same name | `GET /onchain/search/pools?network=solana` | every Solana token trading under that symbol or name |
| Rank the candidates | `GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools` | `coingecko_coin_id`, token-side `total_reserve_in_usd`, 24h volume, top pool's trades and creation date |
| Safety details | `GET /onchain/networks/solana/tokens/{mint}/info` | `mint_authority`, `freeze_authority`, holder count, top-10 share, developer holding, GT Score |
| Price and liquidity | `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | price, FDV, token-side liquidity, 24h volume |
| Age and trading activity | `GET /onchain/networks/solana/tokens/{mint}/pools` | oldest `pool_created_at`, 24h buys and sells across pools |
| Listed coins only | `GET /coins/{id}` | `public_notice`, `additional_notices`, market-cap rank, 24h change, reviewed description |
| Analyst plan only | `GET /onchain/networks/solana/tokens/{mint}/top_holders` | top-10 share with liquidity-pool wallets removed (skipped on the Demo plan) |

How the data becomes an answer:

- **Disambiguation** (`src/resolve/`): candidates are ranked by CoinGecko listing, token-side liquidity, holders, volume and trade counts. A pool's own `reserve_in_usd` is deliberately not used for ranking: real data contains fake "PEPE" tokens whose pool shows millions of dollars while the token's side is under $100.
- **Verdict** (`src/risk/`): a deterministic rule engine turns the fields above into green, yellow or red. Every reason carries the API field it came from; tap **Explain more** in the bot to see them. Thresholds are in `src/risk/thresholds.ts`.
- **Explanation** (`src/llm/`): Claude only rewrites the engine's sentences into friendlier language. Its text is discarded if it contains a number that was not in the facts.

The demo/pro switch (`COINGECKO_PLAN`) selects the host and the key header. The client adds timeouts, a small TTL cache and backoff on HTTP 429.

**The risk rating is Gecko Guard's own analysis. It is not a CoinGecko rating and not financial advice.**

Data: Powered by [CoinGecko API](https://www.coingecko.com/en/api/)

## How Solana is used

Phase 1 covers Solana tokens only: every lookup is on the `solana` network, tokens are identified by their mint address, and the checks are the ones that matter for SPL tokens (mint authority, freeze authority, holder concentration, pool liquidity and age).

_To be completed in the next phases:_ swaps through Jupiter with approval on the user's phone, wallet linking, and a Squads multisig option. `HELIUS_RPC_URL` in `.env.example` is reserved for that work and is not read by the Phase 1 code paths.

## Project layout

```
src/
  coingecko/   API client (plan switch, cache, 429 backoff), raw types, normalizer, coin-list index
  risk/        deterministic risk engine and its thresholds
  resolve/     input classification, candidate ranking, resolver
  llm/         Claude intent parsing + explanation, with regex and template fallbacks
  bot/         grammY bot: handlers, message texts, callback data
  service.ts   front-end independent core (Telegram now, Alexa later)
  index.ts     entrypoint
test/          unit tests and replay tests
test/fixtures/ recorded API responses (see test/fixtures/README.md)
docs/research/ API research this build is based on
```

## Safety notes

- The bot only reads public market data. It holds no wallet keys and cannot move funds.
- API keys live in `.env`, which is git-ignored. `.env.example` contains placeholders only.
- A green rating means "no major warning signs in the data we checked". It is never a promise.
