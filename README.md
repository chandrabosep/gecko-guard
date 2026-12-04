# Gecko Guard

A Telegram bot and an Alexa skill that tell someone new to crypto, in plain English, how risky a Solana token looks.

Ask about a token by name, ticker or contract address (or out loud: "Alexa, ask Gecko Guard is BONK safe"). You get a 🟢 / 🟡 / 🔴 verdict, a short explanation, and the numbers behind it. Lots of tokens share a name, so for a ticker like `PEPE` the bot picks the most established one, shows its contract address, and lists the look-alikes.

You can also just ask, in your own words: "compare BONK and WIF", "what's trending on Solana today?", "how has JUP done this week?", "what is a rug pull?". Claude decides which CoinGecko API data to fetch and answers in plain English; the verdict still comes only from the rule engine. See [Ask anything (crypto)](#ask-anything-crypto).

Built for *Long Tail: a CoinGecko API Hackathon on Solana* (Consumer track).

> **Status.** Token checks, ticker disambiguation and free-form questions work in Telegram and by voice through an Alexa skill. A voice "buy" or "sell" is read back and sent to your phone as a request; nothing is executed. Buying and selling (Jupiter) with wallet approval, and Squads multisig, are later phases and are not in this code yet.

## Quick start

You need three things (the third is optional):

| Variable | Where to get it | Required |
|---|---|---|
| `COINGECKO_API_KEY` + `COINGECKO_PLAN` | [CoinGecko API](https://www.coingecko.com/en/api/pricing). Use `demo` for a free Demo key, `pro` for a paid or hackathon Analyst key | yes |
| `TELEGRAM_BOT_TOKEN` | Message [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot` | yes |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com/) | no |

Without `ANTHROPIC_API_KEY` the bot still works: it uses a regex intent parser and a template explanation instead of Claude, and it answers token checks only ("ask anything" needs the key).

The Alexa skill is optional and needs no extra keys to run, only a skill of your own in Amazon's developer console: see [Alexa](#alexa).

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

The Telegram bot uses long polling, so it needs no public URL, port or tunnel. Open your bot in Telegram and send `/start`.

The same process also listens on `PORT` (default 3000) for the Alexa skill. You can ignore that unless you set the skill up; if port 3000 is taken, set `PORT` (or `HOST_PORT` for Docker) to another one.

### Try it

- `BONK`
- `is WIF safe?`
- `/check PEPE` (several tokens share this name; tap **Show other tokens with this name**)
- paste any Solana token address
- `compare BONK and WIF`, `what's trending on Solana today?`, `how has JUP done this week?`, `what is a rug pull?` (needs `ANTHROPIC_API_KEY`)

### Checks

```bash
pnpm test        # unit + replay tests, no network or keys needed
pnpm typecheck
```

## Ask anything (crypto)

Free text that is not a plain token check goes to an agent: Claude with a small set of tools over the CoinGecko API (`src/agent/`). It needs `ANTHROPIC_API_KEY`; without one both front-ends keep to token checks.

| Ask | What the agent calls | CoinGecko API behind it |
|---|---|---|
| "should I buy GRASS?", "why is BONK rated yellow?" | `check_token` | the full check below: resolver, token info, pools, `coins/{id}`, top holders, supply breakdown |
| "compare BONK and WIF", "which is safer, JUP or RAY?" | `compare_tokens` (2 to 4 tokens) | the same check, once per token |
| "which tokens are called PEPE?" | `search_tokens` | `coins/list`, `onchain/search/pools`, `tokens/multi` |
| "what's trending on Solana today?" | `trending_solana` | `GET /onchain/networks/solana/trending_pools` |
| "how has JUP done this week?" | `token_price_history` | `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{day\|hour}` (Analyst plan); on the Demo plan the top pool's `pools/{pool}/ohlcv` |
| "top gainers on Solana?" | `solana_top_movers` | `GET /coins/markets?category=solana-ecosystem` |
| "what is a rug pull?", "how do wallets work?" | nothing | none: general education needs no data |

The model chooses the tools. The code decides what it may say:

- **The verdict is never the model's.** 🟢 / 🟡 / 🔴 exists only in the results of `check_token` and `compare_tokens`, which run the deterministic rule engine. A verdict emoji in an answer that the engine did not return in that turn is rejected.
- **Number guard** (`src/agent/guard.ts`). Every number in the answer has to appear in that turn's tool results or in the user's own message, allowing for formatting ("$1,312,345", "$1.31M", "1.3 million dollars") and for rounding to the precision the answer uses. Calculated or remembered figures fail. A failing draft is sent back to the model once with the offending numbers named; if the rewrite fails too, the user gets a fixed reply built from the engine's own summary. Small counts and a few everyday numbers (24 hours, a 12-word seed phrase, 100%) are let through.
- **No advice, no trades.** The same check rejects recommendations and promises ("you should buy", "is safe", "guaranteed"). The agent has no tool that buys, sells, signs or sends anything. "buy 1 SOL of BONK" never reaches it: buy and sell messages go to the trade-request flow, and "should I buy X" is answered with the verdict and the reasons.
- **Scope.** Crypto, Solana, tokens and wallet safety. "What's the weather?" gets a one-line redirect.
- **Limits.** At most 6 tool calls per message, 45 seconds overall, and 20 agent answers per chat per hour (token checks are not limited). Tool results are compact JSON, cached for a minute on top of the client's own cache.
- **Memory.** The last 6 turns per chat are kept in memory for 30 minutes so that "and how has it done this week?" works. Nothing is written to disk.

In Telegram, `BONK`, `is WIF safe?` and `/check PEPE` still answer with the verdict card, which is faster and has the buttons. An agent answer that used CoinGecko data carries the attribution line, and a **Full report** button for each token it checked.

Models are set in `.env`: `AGENT_MODEL` (default `claude-opus-5-5`) for Telegram and `AGENT_VOICE_MODEL` (default `claude-haiku-5-5`) for Alexa. The system prompt and tool definitions are a fixed prefix marked for prompt caching. On models that support it, requests opt in to Anthropic's server-side refusal fallback.

## Alexa

The skill is a second front-end on the same process and the same code path as the bot (`src/service.ts`).

| Say | What you get |
|---|---|
| "Alexa, ask Gecko Guard is BONK safe" (also "tell me about…", "what do you think about…", "how is … doing", "should I buy…") | The verdict first, then the main concerns, in under about 40 words. If you have linked Telegram, the full verdict card is sent there. |
| a name many tokens share, e.g. PEPE | How many Solana tokens use that name, a description of the most established one, and the ranked list in Telegram. |
| "…what's trending on Solana", "…how has Jupiter done this week", "…what is a rug pull", "…compare BONK and WIF" | A spoken answer of about 40 words from the agent ([Ask anything](#ask-anything-crypto)). If it cannot be finished inside the time limit and you have linked Telegram, the full written answer is sent there. |
| "…link my Telegram" | A six-digit code (10 minutes, single use). Send `/link 123456` to the bot. `/unlink` disconnects. "What's the code" reads the same code again. |
| "…send the report to my Telegram" / "…send the BONK report to my Telegram" | The full card for the token you name. With no token named, whatever you asked about last: that token's card, or the written answer to your last question ("what's trending on Solana"). |
| "…buy 500 rupees of BONK" / "…sell half my BONK" | Alexa reads the order back and asks. On "yes" a trade request goes to your Telegram. **Alexa never executes a trade**; wallet approval arrives in the next phase. |

Alexa only hands your words to the skill while its session is open: after "Alexa, open Gecko Guard" you can just keep talking, otherwise start with "Alexa, ask Gecko Guard …" or Alexa answers by herself.

How the voice path is kept honest and fast:

- **No model writes a token verdict.** For "is BONK safe" the sentence is assembled from the risk engine's own phrases, with numbers from CoinGecko API data rounded and written as words ("130 thousand dollars"). No emoji, symbols or contract addresses are spoken.
- **Free-form questions go to the agent, on a fast model.** Alexa only passes a skill the words that follow a phrase it recognises, so the model has catch-all intents behind the words questions start with ("what…", "how…", "why…", "is…", "should…", "compare…", "tell me…"). The skill puts that word back and hands the sentence to the agent, whose answer goes through the same number guard and is then stripped to plain speakable words. A sentence that belongs to a fixed intent (send the report, link, the code, a buy or sell order) is handed back to it, and "is BONK safe" keeps the deterministic verdict.
- **6.5 second limit.** Alexa drops a reply after about 8 seconds. If a lookup is still running at 6.5 seconds the skill says so, and the full report is finished and sent to Telegram afterwards. A question that runs out of time is answered in writing in Telegram instead; if the token had already been checked by then, Alexa speaks the engine's verdict.
- **Requests are verified.** `POST /alexa` checks Alexa's signature and timestamp on every request (Amazon's rules for self-hosted skills) and, with `ALEXA_SKILL_ID` set, refuses requests for any other skill. `ALEXA_VERIFY_SIGNATURE=false` exists for local `curl` tests only and is refused when `NODE_ENV=production`.
- **Linking** is a pairing code spoken by Alexa and typed into Telegram. The link is kept in `DATA_DIR/links.json` (git-ignored; a Docker volume in `docker-compose.yml`).
- **The token names Alexa listens for come from the CoinGecko API, not from a typed list.** `pnpm alexa:sync-tokens` regenerates the model's `TOKEN` slot values from the 250 largest Solana-ecosystem coins and the tokens in the trending pools: each value's id is the CoinGecko coin id (or the mint address), and the ways of saying its name and ticker are derived by rule ("jito", "j. t. o.", "pump dot fun", "ai sixteen z."). Re-run it weekly and rebuild the skill. In between, the first response of every session hands Alexa today's trending tokens as dynamic entities (`Dialog.UpdateDynamicEntities`), so a token that started trending this morning is recognised without a rebuild and is checked by its mint address. These are recognition hints only; every lookup is live. Details in [docs/alexa-setup.md](docs/alexa-setup.md#token-names).

Setup is written out click by click in **[docs/alexa-setup.md](docs/alexa-setup.md)**: run the app, expose it with `cloudflared tunnel --url http://localhost:3000`, create a Custom skill, paste [`alexa/skill-package/interactionModels/custom/en-US.json`](alexa/skill-package/interactionModels/custom/en-US.json) into the JSON Editor, and point the endpoint at `https://<your-address>/alexa`. The same guide covers beta-test invites for people on other Amazon accounts and hosting on Fly.io ([`fly.toml`](fly.toml)).

A skill in development only works for the Amazon account that owns it, so the Telegram bot is the way to try Gecko Guard without any setup.

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Port for `POST /alexa` and `GET /healthz` | `3000` |
| `PUBLIC_BASE_URL` | Public https address of this server (tunnel or host). The skill endpoint is this plus `/alexa` | none |
| `ALEXA_SKILL_ID` | Your skill's ID; requests for other skills are refused | none |
| `ALEXA_VERIFY_SIGNATURE` | Signature and timestamp checks. Leave on | `true` |
| `ALEXA_DYNAMIC_ENTITIES` | Send today's trending tokens to Alexa at the start of each session | `true` |
| `DATA_DIR` | Folder for the Alexa-to-Telegram link file | `./data` |

## How CoinGecko API is used

All token data in the bot and the skill comes from the CoinGecko API. Nothing is hard-coded and nothing is estimated: if a value is missing the bot says "unknown". That includes the token names the Alexa skill listens for: they are generated from the API (last two rows of the table), not typed in.

| Step | Endpoint | What the bot takes from it |
|---|---|---|
| Find CoinGecko-listed coins for a ticker | `GET /coins/list?include_platform=true` (cached for a day) | which listed coins have a Solana mint and match the ticker or name; how many share the ticker on other chains |
| Find unlisted tokens with the same name | `GET /onchain/search/pools?network=solana` | every Solana token trading under that symbol or name |
| Rank the candidates | `GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools` | `coingecko_coin_id`, token-side `total_reserve_in_usd`, 24h volume, top pool's trades and creation date |
| Safety details | `GET /onchain/networks/solana/tokens/{mint}/info` | `mint_authority`, `freeze_authority`, holder count, top-10 share, developer holding, GT Score |
| Price and liquidity | `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | price, FDV, token-side liquidity, 24h volume |
| Age and trading activity | `GET /onchain/networks/solana/tokens/{mint}/pools` | oldest `pool_created_at`, 24h buys and sells across pools, and per pool the 24h volume and `unique_traders` (how many wallets did the trading) |
| Listed coins only | `GET /coins/{id}` | `public_notice`, `additional_notices`, market-cap rank, 24h change, reviewed description, circulating and total supply |
| Analyst plan only | `GET /onchain/networks/solana/tokens/{mint}/top_holders` | top-10 share with liquidity-pool wallets removed (skipped on the Demo plan) |
| Analyst plan, listed coins only | `GET /coins/{id}/supply_breakdown` | wallets CoinGecko itself lists as non-circulating (team, treasury, vesting), with its labels. Matched by address against the top holders |
| Ask anything: what is trending | `GET /onchain/networks/solana/trending_pools` | the tokens in the trending pools: price, 24h change, 24h volume, trades, pool size and age |
| Ask anything: price history | `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe}` (Analyst plan), else `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | daily or hourly candles, reduced to start and end price, change, high, low, volume, best and worst day |
| Ask anything: biggest movers | `GET /coins/markets?category=solana-ecosystem` | 24h and 7d change of the 250 largest listed Solana-ecosystem coins, sorted into gainers and losers |
| Alexa: the token names to listen for (`pnpm alexa:sync-tokens`, run weekly) | `GET /coins/markets?category=solana-ecosystem` and `GET /onchain/networks/solana/trending_pools` (24h, 6h, 1h) | id, name and ticker of the 250 largest listed coins and of the tokens trending at that moment. They become the `TOKEN` slot values of the Alexa interaction model, with spoken forms derived by rule |
| Alexa: today's trending names, live | `GET /onchain/networks/solana/trending_pools` (kept for 15 minutes) | mint, name and ticker of the base token of each trending pool, sent to Alexa as dynamic entities at the start of a session. A match is checked by its mint address. A match on a generated value is turned into its ticker with `coins/list` |

How the data becomes an answer:

- **Disambiguation** (`src/resolve/`): candidates are ranked by CoinGecko listing, token-side liquidity, holders, volume and trade counts. A pool's own `reserve_in_usd` is deliberately not used for ranking: real data contains fake "PEPE" tokens whose pool shows millions of dollars while the token's side is under $100.
- **Verdict** (`src/risk/`): a deterministic rule engine turns the fields above into green, yellow or red. Every reason carries the API field it came from; tap **Explain more** in the bot to see them. Thresholds are in `src/risk/thresholds.ts`, with notes on which numbers come from the Builder Kit and which are our own.
- **Fake-looking volume**: two checks. 24h volume above 20 times the money in the token's pools is a caution and above 50 times a warning (the Builder Kit's trading recipe marks high volume-to-liquidity as possible wash trading; our limits are wider because real tokens such as cbBTC reach 14 times). Volume of $10K or more that came from 10 wallets or fewer ($5K or more per wallet) is flagged as staged. Together they can make a token yellow, never red on their own.
- **Big holders, said honestly**: when CoinGecko's supply breakdown names a big wallet as non-circulating (for example "Orca Community Treasury Wallet"), that wallet is left out of the top-10 share and shown separately. When nothing in the data says whose the big wallets are, as for JUP, the bot says exactly that. For a token in CoinGecko's top 500 with a year of trading, healthy liquidity and thousands of holders it stays a visible caution but does not turn the verdict yellow by itself.
- **Explanation** (`src/llm/`): Claude only rewrites the engine's sentences into friendlier language. Its text is discarded if it contains a number that was not in the facts.
- **Ask anything** (`src/agent/`): Claude picks which of the endpoints above to call through six tools and writes the answer. Every number it states has to be in the CoinGecko data fetched for that answer, and a verdict only ever comes from the rule engine. Details in [Ask anything (crypto)](#ask-anything-crypto).
- **Voice** (`src/alexa/voice.ts`): the same verdict and facts, spoken. Built from a fixed template with no model involved.
- **Token names for speech recognition** (`src/alexa/tokenHints.ts`, `src/alexa/trending.ts`): API names and tickers are turned into sayable words by rule. They only help Alexa hear a name; which token that name means is still decided by the lookup above.

The demo/pro switch (`COINGECKO_PLAN`) selects the host and the key header. The client adds timeouts, a small TTL cache and backoff on HTTP 429.

**The risk rating is Gecko Guard's own analysis. It is not a CoinGecko rating and not financial advice.**

Data: Powered by [CoinGecko API](https://www.coingecko.com/en/api/)

## How Solana is used

The current build covers Solana tokens only: every lookup is on the `solana` network, tokens are identified by their mint address, and the checks are the ones that matter for SPL tokens (mint authority, freeze authority, holder concentration, pool liquidity and age).

_To be completed in the next phases:_ swaps through Jupiter with approval on the user's phone, wallet linking, and a Squads multisig option. `HELIUS_RPC_URL` in `.env.example` is reserved for that work and is not read by the current code paths.

## Project layout

```
src/
  coingecko/   API client (plan switch, cache, 429 backoff), raw types, normalizer, coin-list index
  risk/        deterministic risk engine and its thresholds
  resolve/     input classification, candidate ranking, resolver
  llm/         Claude intent parsing + explanation, with regex and template fallbacks
  agent/       "ask anything": the tool-use loop, the CoinGecko tools, the answer guard, chat memory and rate limit
  bot/         grammY bot: handlers, routing between card and agent, message texts, callback data, pushes to a linked chat
  alexa/       Alexa skill: intent handlers, catch-all questions, spoken wording, slot reading, the voice deadline,
               token names generated from API data, trending tokens as dynamic entities
  linking/     pairing codes and the Alexa-to-Telegram link store (JSON file behind a small interface)
  server.ts    Express app: POST /alexa (signature-verified) and GET /healthz
  service.ts   front-end independent core used by both Telegram and Alexa
  index.ts     entrypoint: one process runs the bot and the HTTP server
alexa/
  skill-package/   interaction models (en-US, en-IN; the TOKEN values are generated) and a skill manifest template
  sample-requests/ hand-made requests for local curl tests
  token-pronunciations.json  the few spoken forms no rule can derive; pronunciation only, not token data
scripts/
  sync-alexa-tokens.ts  pnpm alexa:sync-tokens: regenerate the TOKEN slot values from the CoinGecko API
  record-fixtures.ts    pnpm fixtures:record: record API responses for the offline tests
test/          unit tests and replay tests
test/fixtures/ recorded API responses (see test/fixtures/README.md)
docs/alexa-setup.md  console, tunnel, device, beta-test and hosting steps
docs/research/ API research this build is based on
```

## Safety notes

- The bot and the skill only read public market data. They hold no wallet keys and cannot move funds.
- The question-answering agent can only read: its tools look data up, and none of them trades, signs or sends. Buy and sell messages are routed away from it.
- Voice can only ask for a trade request to be sent to the linked phone. Anyone in the room can talk to a speaker, so nothing said to Alexa is treated as approval.
- API keys live in `.env`, which is git-ignored. `.env.example` contains placeholders only.
- A green rating means "no major warning signs in the data we checked". It is never a promise.
