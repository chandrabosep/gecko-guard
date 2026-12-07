# Gecko Guard

A Telegram bot and an Alexa skill that tell someone new to crypto, in plain English, how risky a Solana token looks, and let them buy or sell it with their own wallet's approval.

Ask about a token by name, ticker or contract address (or out loud: "Alexa, ask Gecko Guard is BONK safe"). You get a 🟢 / 🟡 / 🔴 verdict, a short explanation, and the numbers behind it. Lots of tokens share a name, so for a ticker like `PEPE` the bot picks the most established one, shows its contract address, and lists the look-alikes.

You can also just ask, in your own words: "compare BONK and WIF", "what's trending on Solana today?", "how has JUP done this week?", "what is a rug pull?". Claude decides which Coingecko API data to fetch and answers in plain English; the verdict still comes only from the rule engine. See [Ask anything (crypto)](#ask-anything-crypto).

Connect a wallet and you can also ask "what's in my wallet", "buy $5 of BONK" or "sell half my WIF". The bot checks the token, shows a live Jupiter quote with every cost, and gives you an approve button. The trade only happens if you approve it in Phantom or Solflare. Gecko Guard never holds a key. See [Wallet, portfolio and trading](#wallet-portfolio-and-trading).

Built for *Long Tail: a Coingecko API Hackathon on Solana* (Consumer track).

The same server shows a one-page website at `/` (what it is, what to say, how it stays safe, which Coingecko API data it uses) and a privacy page at `/privacy`.

> **Status.** Token checks, ticker disambiguation, free-form questions, wallet connection, portfolio, and buying and selling through Jupiter with approval in the user's wallet are in this code, in Telegram and by voice through an Alexa skill. Trades run on Solana mainnet with real money and are capped at $50 each by default. The wallet step (opening the approval page inside Phantom or Solflare and signing there) is covered by automated tests and a headless-browser run with a stand-in wallet, but **has not been run on a real phone yet**: [docs/trading.md](docs/trading.md#what-has-been-tested-and-what-has-not) says exactly what is and is not tested. A Squads multisig option is not built.

## Quick start

You need three things (the third is optional):

| Variable | Where to get it | Required |
|---|---|---|
| `COINGECKO_API_KEY` + `COINGECKO_PLAN` | [Coingecko API](https://www.coingecko.com/en/api/pricing). Use `demo` for a free Demo key, `pro` for a paid or hackathon Analyst key | yes |
| `TELEGRAM_BOT_TOKEN` | Message [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot` | yes |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com/) | no |

Without `ANTHROPIC_API_KEY` the bot still works: it uses a regex intent parser and a template explanation instead of Claude, and it answers token checks only ("ask anything" needs the key).

The Alexa skill is optional and needs no extra keys to run, only a skill of your own in Amazon's developer console: see [Alexa](#alexa).

Wallets and trading are optional too. They need `PUBLIC_BASE_URL`, an https address a phone can reach (a tunnel is fine): see [Wallet, portfolio and trading](#wallet-portfolio-and-trading).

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

The Telegram bot uses long polling, so token checks and questions need no public URL, port or tunnel. Open your bot in Telegram and send `/start`.

The same process also listens on `PORT` (default 3000) for the Alexa skill and for the wallet pages. You can ignore that unless you set one of them up; if port 3000 is taken, set `PORT` (or `HOST_PORT` for Docker) to another one.

### Try it

- `BONK`
- `is WIF safe?`
- `/check PEPE` (several tokens share this name; tap **Show other tokens with this name**)
- paste any Solana token address
- `compare BONK and WIF`, `what's trending on Solana today?`, `how has JUP done this week?`, `what is a rug pull?` (needs `ANTHROPIC_API_KEY`)
- `/wallet <address>` then `/portfolio` to look at any wallet
- `/wallet`, then `buy $1 of BONK` and `sell all my BONK` (needs `PUBLIC_BASE_URL` and a wallet app on your phone)

### Checks

```bash
pnpm test        # unit + replay tests, no network or keys needed
pnpm typecheck
pnpm trade:dry-check   # live: Coingecko rate + a real Jupiter quote for "buy $5 of BONK". Signs and sends nothing
```

## Ask anything (crypto)

Free text that is not a plain token check goes to an agent: Claude with a small set of tools over the Coingecko API (`src/agent/`). It needs `ANTHROPIC_API_KEY`; without one both front-ends keep to token checks.

| Ask | What the agent calls | Coingecko API behind it |
|---|---|---|
| "should I buy GRASS?", "why is BONK rated yellow?" | `check_token` | the full check below: resolver, token info, pools, `coins/{id}`, top holders, supply breakdown |
| "compare BONK and WIF", "which is safer, JUP or RAY?" | `compare_tokens` (2 to 4 tokens) | the same check, once per token |
| "which tokens are called PEPE?" | `search_tokens` | `coins/list`, `onchain/search/pools`, `tokens/multi` |
| "what's trending on Solana today?" | `trending_solana` | `GET /onchain/networks/solana/trending_pools` |
| "how has JUP done this week?" | `token_price_history` | `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{day\|hour}` (Analyst plan); on the Demo plan the top pool's `pools/{pool}/ohlcv` |
| "top gainers on Solana?" | `solana_top_movers` | `GET /coins/markets?category=solana-ecosystem` |
| "top 3 Solana AI tokens?" | `solana_category_top` | `GET /coins/markets?category=artificial-intelligence` (and `ai-agents`), kept to the coins also in `category=solana-ecosystem` |
| "what do I hold?", "how are my bags doing?" | `wallet_portfolio` | `GET /onchain/wallets/{address}/balances` (Analyst plan), else RPC balances priced with `tokens/multi` and `simple/price` |
| "buy $5 of it", "sell half of that" (about a token from the conversation) | `prepare_trade` | the token check and `simple/price`; then a Jupiter quote. Puts a trade card in the chat, nothing more |
| "what is a rug pull?", "how do wallets work?" | nothing | none: general education needs no data |

The model chooses the tools. The code decides what it may say:

- **The verdict is never the model's.** 🟢 / 🟡 / 🔴 exists only in the results of `check_token` and `compare_tokens`, which run the deterministic rule engine. A verdict emoji in an answer that the engine did not return in that turn is rejected.
- **Number guard** (`src/agent/guard.ts`). Every number in the answer has to appear in that turn's tool results or in the user's own message, allowing for formatting ("$1,312,345", "$1.31M", "1.3 million dollars") and for rounding to the precision the answer uses. Calculated or remembered figures fail. A failing draft is sent back to the model once with the offending numbers named; if the rewrite fails too, the user gets a fixed reply built from the engine's own summary. Small counts and a few everyday numbers (24 hours, a 12-word seed phrase, 100%) are let through.
- **No advice, no executing.** The same check rejects recommendations and promises ("you should buy", "is safe", "guaranteed"). The agent has no tool that signs, sends or executes anything, and none could: the server holds no key. "buy 1 SOL of BONK" never reaches it: an order that names its token is read by code and becomes a trade card directly. "should I buy X" is answered with the verdict and the reasons.
- **A trade card only when you order one.** `prepare_trade` exists for orders that lean on the conversation ("buy $5 of it"). The code, not the model, decides whether it runs: your own message for that turn must be an instruction to buy or sell (it starts with the order, after words like "ok" or "can you"), and must state the amount the model passed. "Should I buy it?" or an amount the model chose gets an error back and no card. What it produces is the same card a typed order gets, waiting for your approval in the wallet.
- **Scope.** Crypto, Solana, tokens and wallet safety. "What's the weather?" gets a one-line redirect.
- **Limits.** At most 6 tool calls per message, 45 seconds overall, and 20 agent answers per chat per hour (token checks are not limited). Tool results are compact JSON, cached for a minute on top of the client's own cache. The two wallet tools are never cached, only work in a private Telegram chat, and only ever act on the chat that asked.
- **Memory.** The last 6 turns per chat are kept in memory for 30 minutes so that "and how has it done this week?" works. Nothing is written to disk.

In Telegram, `BONK`, `is WIF safe?` and `/check PEPE` still answer with the verdict card, which is faster and has the buttons. An agent answer that used Coingecko data carries the attribution line, and a **Full report** button for each token it checked.

Models are set in `.env`: `AGENT_MODEL` (default `claude-opus-5-5`) for Telegram and `AGENT_VOICE_MODEL` (default `claude-haiku-5-5`) for Alexa. The system prompt and tool definitions are a fixed prefix marked for prompt caching. On models that support it, requests opt in to Anthropic's server-side refusal fallback.

## Wallet, portfolio and trading

**Non-custodial.** The server holds no Solana key. About a wallet it stores only the public address. Jupiter builds each swap for the user's wallet, the wallet app shows it and signs it, and the server carries the bytes between the two. Details, a sequence diagram and the phone test are in **[docs/trading.md](docs/trading.md)**.

| Send | What you get |
|---|---|
| `/wallet` | Buttons that open the connect page inside Phantom or Solflare. You approve the connection and sign a short message (not a transaction, no fee). The server checks the signature and links the wallet to the chat |
| `/wallet <address>` | Watch any address: portfolio only, no trading |
| `/portfolio`, "what's in my wallet" | Each holding with its value, the total, and a 🟢 🟡 🔴 badge on the biggest tokens |
| `buy $5 of BONK`, `buy $10 of WIF`, `/buy 0.05 SOL of JUP` | A trade card (below). Pays with SOL, or `with USDC` |
| `sell half my WIF`, `sell all my PEPE`, `/sell $5 of BONK` | A trade card. Pays out SOL, or `for USDC` |

A trade card shows what you pay, the estimated amount you receive, the least you can receive, the price impact, the fees, the risk verdict, the token's contract address, and the conversion rate that was used ("$500 at 1 SOL = $5,246.32 (Coingecko rate)"). Under it: **Approve in Phantom**, **Approve in Solflare**, **Cancel**.

What happens when you tap approve:

1. The button is an https link that opens our own page inside the wallet app (`https://phantom.com/ul/browse/...`). It carries a one-time token and nothing else.
2. The page shows the same summary. When you continue, the server fetches a **fresh** Jupiter order for your wallet, because a swap transaction is only valid for about a minute.
3. The wallet shows what leaves and what arrives. You approve or decline there.
4. The signed transaction comes back to the server, which verifies your wallet's signature and hands it to Jupiter to land. If Jupiter will not take it, the same signed bytes go out through the app's own RPC node.
5. The result, with a Solscan link, appears on the page and in the chat.

Safety rules, all enforced in code:

- **A limit per trade** (`MAX_TRADE_USD`, default $50), checked with Coingecko's prices and again with Jupiter's.
- **A price-impact limit** (`MAX_PRICE_IMPACT_PCT`, default 3%) and a **slippage limit** (`MAX_SLIPPAGE_BPS`, default 3%). A quote with no impact figure is refused.
- **The risk engine runs before every buy.** A 🔴 token gets a strong warning and no approve button until you tap **I understand the risk**. If the token cannot be checked, no buy is prepared.
- **Approval links** are 256 random bits, work once, last 10 minutes, and are tied to the chat and the wallet. Only that wallet is given the transaction, and only a transaction signed by that wallet is sent.
- **Every number is Jupiter's or Coingecko's.** A refusal says why and that nothing was prepared.
- **Voice and the agent can only ask for a card.** Approving is done in the wallet app, by its owner.

| Variable | Purpose | Default |
|---|---|---|
| `PUBLIC_BASE_URL` | Public https address of this server (tunnel or host). The connect and approve buttons open `<this>/w/...` | none: no wallet connection, no trading |
| `SOLANA_RPC_URL` | JSON-RPC endpoint for balances and the fallback sender. A free Helius key is enough | the public endpoint (rate-limited) |
| `JUPITER_API_KEY` | Optional Jupiter key | none: one quote every two seconds |
| `MAX_TRADE_USD` | Largest single trade, in US dollars | `50` |
| `MAX_SLIPPAGE_BPS` | Largest slippage, in basis points | `300` |
| `MAX_PRICE_IMPACT_PCT` | Largest price impact, in percent | `3` |

A free tunnel gets a new address every time it starts: update `PUBLIC_BASE_URL` and restart the app when that happens.

## Alexa

The skill is a second front-end on the same process and the same code path as the bot (`src/service.ts`).

| Say | What you get |
|---|---|
| "Alexa, ask Gecko Guard is BONK safe" (also "tell me about…", "what do you think about…", "how is … doing", "should I buy…") | The verdict first, then the main concerns, in under about 40 words. If you have linked Telegram, the full verdict card is sent there. |
| a name many tokens share, e.g. PEPE | How many Solana tokens use that name, a description of the most established one, and the ranked list in Telegram. |
| "…what's trending on Solana", "…how has Jupiter done this week", "…what is a rug pull", "…compare BONK and WIF" | A spoken answer of about 40 words from the agent ([Ask anything](#ask-anything-crypto)). If it cannot be finished inside the time limit and you have linked Telegram, the full written answer is sent there. |
| "…link my Telegram" | A six-digit code (10 minutes, single use). Send `/link 123456` to the bot. `/unlink` disconnects. "What's the code" reads the same code again. |
| "…send the report to my Telegram" / "…send the BONK report to my Telegram" | The full card for the token you name. With no token named, whatever you asked about last: that token's card, or the written answer to your last question ("what's trending on Solana"). |
| "…buy $5 of BONK" / "…sell half my BONK" | Alexa reads the order back and asks. On "yes" the trade card, with its approve buttons, goes to your Telegram: "I've sent it to your phone for approval." **Alexa never executes a trade**: it only happens if you approve the card in your wallet app. |
| "…what's in my wallet" | The total value and the three biggest holdings, spoken. The full list goes to Telegram. |
| "…connect my wallet" | The connect buttons go to your Telegram, because a wallet can only be connected from the wallet app. |

Alexa only hands your words to the skill while its session is open: after "Alexa, open Gecko Guard" you can just keep talking, otherwise start with "Alexa, ask Gecko Guard …" or Alexa answers by herself.

How the voice path is kept honest and fast:

- **No model writes a token verdict.** For "is BONK safe" the sentence is assembled from the risk engine's own phrases, with numbers from Coingecko API data rounded and written as words ("130 thousand dollars"). No emoji, symbols or contract addresses are spoken.
- **Free-form questions go to the agent, on a fast model.** Alexa only passes a skill the words that follow a phrase it recognises, so the model has catch-all intents behind the words questions start with ("what…", "how…", "why…", "is…", "should…", "compare…", "tell me…"). The skill puts that word back and hands the sentence to the agent, whose answer goes through the same number guard and is then stripped to plain speakable words. A sentence that belongs to a fixed intent (send the report, link, the code, a buy or sell order) is handed back to it, and "is BONK safe" keeps the deterministic verdict.
- **7 second limit.** Alexa drops a reply after about 8 seconds. After 2 seconds without an answer Alexa says it is on it (a progressive response). If a token lookup is still running at 7 seconds the skill says so, and the full report is finished and sent to Telegram afterwards. A question that runs out of time keeps being worked on: Alexa says "say yes to hear the answer", and a linked user also gets it in writing in Telegram. If the token had already been checked by then, Alexa speaks the engine's verdict.
- **Requests are verified.** `POST /alexa` checks Alexa's signature and timestamp on every request (Amazon's rules for self-hosted skills) and, with `ALEXA_SKILL_ID` set, refuses requests for any other skill. `ALEXA_VERIFY_SIGNATURE=false` exists for local `curl` tests only and is refused when `NODE_ENV=production`.
- **Linking** is a pairing code spoken by Alexa and typed into Telegram. The link is kept in `DATA_DIR/links.json` (git-ignored; a Docker volume in `docker-compose.yml`).
- **The token names Alexa listens for come from the Coingecko API, not from a typed list.** `pnpm alexa:sync-tokens` regenerates the model's `TOKEN` slot values from the 250 largest Solana-ecosystem coins and the tokens in the trending pools: each value's id is the Coingecko coin id (or the mint address), and the ways of saying its name and ticker are derived by rule ("jito", "j. t. o.", "pump dot fun", "ai sixteen z."). Re-run it weekly and rebuild the skill. In between, the first response of every session hands Alexa today's trending tokens as dynamic entities (`Dialog.UpdateDynamicEntities`), so a token that started trending this morning is recognised without a rebuild and is checked by its mint address. These are recognition hints only; every lookup is live. Details in [docs/alexa-setup.md](docs/alexa-setup.md#token-names).

- **The tokens named in the skill's own hints come from the API too, and the hints take turns.** "For example: is … safe?" names one of the largest coins in Coingecko's Solana meme category whose name is one plain word (`GET /coins/markets?category=solana-meme-coins`, refreshed every six hours). No token name is written in the skill's code. Each hint in a session gives a different example of a different kind, so the same sentence is not heard twice.
- **On a screen, a card.** An Echo Show gets an APL card with each answer: an opening screen, the verdict with the token's picture and its key numbers, the trending list, the wallet. Token pictures are Coingecko's own image URLs. See [On a screen](docs/alexa-setup.md#on-a-screen).

Setup is written out click by click in **[docs/alexa-setup.md](docs/alexa-setup.md)**: run the app, expose it with `cloudflared tunnel --url http://localhost:3000`, create a Custom skill, paste [`alexa/skill-package/interactionModels/custom/en-US.json`](alexa/skill-package/interactionModels/custom/en-US.json) into the JSON Editor, and point the endpoint at `https://<your-address>/alexa`. The same guide covers beta-test invites for people on other Amazon accounts and hosting on Fly.io ([`fly.toml`](fly.toml)).

A skill in development only works for the Amazon account that owns it, so the Telegram bot is the way to try Gecko Guard without any setup.

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Port for `POST /alexa` and `GET /healthz` | `3000` |
| `PUBLIC_BASE_URL` | Public https address of this server (tunnel or host). The skill endpoint is this plus `/alexa`; the wallet pages are this plus `/w`; the pictures on Alexa's opening screen are this plus `/assets/alexa`, and the banners above Telegram messages are this plus `/assets/telegram` (on Render, `RENDER_EXTERNAL_URL` serves for both sets of pictures when this is not set; with neither, Telegram messages are plain text) | none |
| `ALEXA_SKILL_ID` | Your skill's ID; requests for other skills are refused | none |
| `ALEXA_VERIFY_SIGNATURE` | Signature and timestamp checks. Leave on | `true` |
| `ALEXA_DYNAMIC_ENTITIES` | Send today's trending tokens to Alexa at the start of each session | `true` |
| `DATA_DIR` | Folder for the Alexa-to-Telegram links and the connected wallet addresses | `./data` |

## How Coingecko API is used

All token data in the bot and the skill comes from the Coingecko API. Nothing is hard-coded and nothing is estimated: if a value is missing the bot says "unknown". That includes the token names the Alexa skill listens for: they are generated from the API (last two rows of the table), not typed in.

| Step | Endpoint | What the bot takes from it |
|---|---|---|
| Find Coingecko-listed coins for a ticker | `GET /coins/list?include_platform=true` (cached for a day) | which listed coins have a Solana mint and match the ticker or name; how many share the ticker on other chains |
| Find unlisted tokens with the same name | `GET /onchain/search/pools?network=solana` | every Solana token trading under that symbol or name |
| Rank the candidates | `GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools` | `coingecko_coin_id`, token-side `total_reserve_in_usd`, 24h volume, top pool's trades and creation date |
| Safety details | `GET /onchain/networks/solana/tokens/{mint}/info` | `mint_authority`, `freeze_authority`, holder count, top-10 share, developer holding, GT Score |
| Price and liquidity | `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | price, FDV, token-side liquidity, 24h volume |
| Age and trading activity | `GET /onchain/networks/solana/tokens/{mint}/pools` | oldest `pool_created_at`, 24h buys and sells across pools, and per pool the 24h volume and `unique_traders` (how many wallets did the trading) |
| Listed coins only | `GET /coins/{id}` | `public_notice`, `additional_notices`, market-cap rank, 24h change, reviewed description, circulating and total supply |
| Analyst plan only | `GET /onchain/networks/solana/tokens/{mint}/top_holders` | top-10 share with liquidity-pool wallets removed (skipped on the Demo plan) |
| Analyst plan, listed coins only | `GET /coins/{id}/supply_breakdown` | wallets Coingecko itself lists as non-circulating (team, treasury, vesting), with its labels. Matched by address against the top holders |
| Ask anything: what is trending | `GET /onchain/networks/solana/trending_pools` | the tokens in the trending pools: price, 24h change, 24h volume, trades, pool size and age |
| Ask anything: price history | `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe}` (Analyst plan), else `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | daily or hourly candles, reduced to start and end price, change, high, low, volume, best and worst day |
| Alexa: the tokens named in hints | `GET /coins/markets?category=solana-meme-coins` | the names of the largest coins that are one plain, sayable word ("for example: is … safe?") |
| Ask anything: biggest movers | `GET /coins/markets?category=solana-ecosystem` | 24h and 7d change of the 250 largest listed Solana-ecosystem coins, sorted into gainers and losers |
| Portfolio | `GET /onchain/wallets/{address}/balances?networks=solana` (Analyst plan) | the wallet's 50 largest holdings with amount, price, value and 24h change, the total value, and how many tokens it holds. On the Demo plan: balances from a Solana RPC node, priced with `tokens/multi` |
| Trades: turning money into SOL | `GET /simple/price?ids=solana,usd-coin&vs_currencies=usd` (kept for 30 seconds) | the price of SOL and USDC in dollars and in the currency the user named. "$5" becomes an exact amount of SOL at this rate, and the trade card states the rate |
| Trades: the token's price and decimals | `GET /onchain/networks/solana/tokens/{mint}` (the same call as the check) | the price used for "buy 1000 BONK" and "sell $5 of BONK", the value checked against the trade limit, and the decimals used to show amounts |
| Alexa: the token names to listen for (`pnpm alexa:sync-tokens`, run weekly) | `GET /coins/markets?category=solana-ecosystem` and `GET /onchain/networks/solana/trending_pools` (24h, 6h, 1h) | id, name and ticker of the 250 largest listed coins and of the tokens trending at that moment. They become the `TOKEN` slot values of the Alexa interaction model, with spoken forms derived by rule |
| Alexa: today's trending names, live | `GET /onchain/networks/solana/trending_pools` (kept for 15 minutes) | mint, name and ticker of the base token of each trending pool, sent to Alexa as dynamic entities at the start of a session. A match is checked by its mint address. A match on a generated value is turned into its ticker with `coins/list` |

How the data becomes an answer:

- **Disambiguation** (`src/resolve/`): candidates are ranked by Coingecko listing, token-side liquidity, holders, volume and trade counts. A pool's own `reserve_in_usd` is deliberately not used for ranking: real data contains fake "PEPE" tokens whose pool shows millions of dollars while the token's side is under $100.
- **Verdict** (`src/risk/`): a deterministic rule engine turns the fields above into green, yellow or red. Every reason carries the API field it came from; tap **Explain more** in the bot to see them. Thresholds are in `src/risk/thresholds.ts`, with notes on which numbers come from the Builder Kit and which are our own.
- **Fake-looking volume**: two checks. 24h volume above 20 times the money in the token's pools is a caution and above 50 times a warning (the Builder Kit's trading recipe marks high volume-to-liquidity as possible wash trading; our limits are wider because real tokens such as cbBTC reach 14 times). Volume of $10K or more that came from 10 wallets or fewer ($5K or more per wallet) is flagged as staged. Together they can make a token yellow, never red on their own.
- **Big holders, said honestly**: when Coingecko's supply breakdown names a big wallet as non-circulating (for example "Orca Community Treasury Wallet"), that wallet is left out of the top-10 share and shown separately. When nothing in the data says whose the big wallets are, as for JUP, the bot says exactly that. For a token in Coingecko's top 500 with a year of trading, healthy liquidity and thousands of holders it stays a visible caution but does not turn the verdict yellow by itself.
- **Explanation** (`src/llm/`): Claude only rewrites the engine's sentences into friendlier language. Its text is discarded if it contains a number that was not in the facts.
- **Ask anything** (`src/agent/`): Claude picks which of the endpoints above to call through six tools and writes the answer. Every number it states has to be in the Coingecko data fetched for that answer, and a verdict only ever comes from the rule engine. Details in [Ask anything (crypto)](#ask-anything-crypto).
- **Voice** (`src/alexa/voice.ts`): the same verdict and facts, spoken. Built from a fixed template with no model involved.
- **Token names for speech recognition** (`src/alexa/tokenHints.ts`, `src/alexa/trending.ts`): API names and tickers are turned into sayable words by rule. They only help Alexa hear a name; which token that name means is still decided by the lookup above.
- **Trades** (`src/trade/`): the same resolver picks the token and the same rule engine rates it before every buy. Coingecko's prices do the money conversion and set the value that is checked against the trade limit. Jupiter supplies the swap quote; its numbers are shown next to Coingecko's, never mixed with them.

The demo/pro switch (`COINGECKO_PLAN`) selects the host and the key header. The client adds timeouts, a small TTL cache and backoff on HTTP 429.

**The risk rating is Gecko Guard's own analysis. It is not a Coingecko rating and not financial advice.**

Data: Powered by [Coingecko API](https://www.coingecko.com/en/api/)

## How Solana is used

Everything the app does is on Solana mainnet.

**Reading.** Every lookup is on the `solana` network and a token is identified by its mint address. The checks are the ones that matter for SPL tokens: mint authority, freeze authority, holder concentration, pool liquidity and age.

**Wallets.** A wallet is connected by signing a message with it (`signMessage`, Ed25519). The server verifies the signature with Node's built-in crypto and stores the public address. No transaction, no fee, no key on the server. Balances come from Coingecko's wallet endpoint, or from a Solana RPC node with `getBalance` and `getTokenAccountsByOwner` for both the Token and the Token-2022 program. Sale amounts ("half", "all") are integer arithmetic on the raw balance read from the RPC node.

**Swaps.** Jupiter Swap API V2 (`https://api.jup.ag/swap/v2`):

- `GET /order` with the user's wallet as `taker` returns a quote and an unsigned version-0 transaction for that wallet. It is asked once for the trade card and again, fresh, when the user taps approve, because the transaction's blockhash is only valid for about a minute.
- The user's wallet signs it (`signTransaction`). The server reads the signed transaction with a small parser of its own (`src/solana/tx.ts`): it checks that the wallet is a required signer, that its signature over the message is valid, and whether the wallet changed the message.
- `POST /execute` lands it. If Jupiter does not accept the transaction (a wallet may add its own guard instructions before signing, which Jupiter rejects), the same signed bytes are sent with `sendTransaction` through the app's RPC node and followed with `getSignatureStatuses` until confirmed, failed or expired. A signed transaction can be processed at most once, so this cannot trade twice.

**Wallet apps.** Telegram buttons only take https links, so the approve button is the wallet's `browse` link (`https://phantom.com/ul/browse/<url>?ref=<origin>`, `https://solflare.com/ul/v1/browse/<url>?ref=<origin>`). It opens our sign page inside the wallet app's browser, where the page reaches the wallet through its injected provider (`window.phantom.solana`, `window.solflare`) or the Wallet Standard. The page loads `@solana/web3.js` 1.99.0 from our own origin for one job: turning Jupiter's bytes into the `VersionedTransaction` a wallet signs.

**What the server never does.** It builds no transaction, holds no key and signs nothing. It cannot move funds, with or without the user.

Not built: a Squads multisig vault with spending limits (researched in [docs/research/solana.md](docs/research/solana.md)).

## Project layout

```
src/
  coingecko/   API client (plan switch, cache, 429 backoff), raw types, normalizer, coin-list index
  risk/        deterministic risk engine and its thresholds
  resolve/     input classification, candidate ranking, resolver
  llm/         Claude intent parsing + explanation, with regex and template fallbacks
  agent/       "ask anything": the tool-use loop, the Coingecko tools, the two wallet tools, the answer guard, chat memory and rate limit
  bot/         grammY bot: handlers, routing between card and agent, message texts, callback data, pushes to a linked chat,
               and the trade desk that turns wallets, portfolios and trades into Telegram cards
  alexa/       Alexa skill: intent handlers, catch-all questions, spoken wording, slot reading, the voice deadline,
               token names generated from API data, trending tokens as dynamic entities, the example token
               named in hints, and the APL cards for devices with a screen
  linking/     pairing codes and the Alexa-to-Telegram link store (JSON file behind a small interface)
  solana/      base58, Ed25519 verification, a transaction reader, the JSON-RPC client, the Jupiter client. No signing code
  wallet/      wallet store (addresses only), one-time link tokens, connect by signed message, wallet deep links, portfolio
  trade/       amount arithmetic, the trade service (prepare, fresh order, submit with fallback), the words for cards and refusals
  web/         routes, security headers and JSON API of the wallet pages
  server.ts    Express app: POST /alexa (signature-verified), GET /healthz, the card pictures under /assets/alexa, the Telegram banners under /assets/telegram,
               the website at / and /privacy, and the wallet pages under /w
  service.ts   front-end independent core used by both Telegram and Alexa
  index.ts     entrypoint: one process runs the bot and the HTTP server
web/           the connect and sign pages a wallet app opens: HTML, CSS, plain scripts, and the vendored @solana/web3.js bundle;
               web/alexa holds the two pictures on Alexa's opening screen;
               web/site is the website (index.html, privacy.html, tokens.css for its colours and fonts, img/). Its Alexa beta link and demo video are the two empty
               values in `LINKS` at the bottom of index.html
alexa/
  skill-package/   interaction models (en-US, en-IN; the TOKEN values are generated), a skill manifest template,
                   and the two store icons in assets/
  sample-requests/ hand-made requests for local curl tests
  token-pronunciations.json  the few spoken forms no rule can derive; pronunciation only, not token data
scripts/
  sync-alexa-tokens.ts  pnpm alexa:sync-tokens: regenerate the TOKEN slot values from the Coingecko API
  record-fixtures.ts    pnpm fixtures:record: record API responses for the offline tests
  trade-dry-check.ts    pnpm trade:dry-check: a live quote for an order, with nothing signed or sent
test/          unit tests and replay tests
test/fixtures/ recorded API responses (see test/fixtures/README.md)
docs/trading.md      wallets, portfolio and trading: the flow, the limits, setup, and the test on a phone
docs/alexa-setup.md  console, tunnel, device, beta-test and hosting steps
docs/research/ API research this build is based on
```

## Safety notes

- **No keys, ever.** The bot and the skill hold no wallet key and cannot move funds. A connected wallet is a public address in `DATA_DIR/wallets.json`.
- **Every trade is approved by its owner, in their wallet app**, after the app has shown what leaves and what arrives. Declining there sends nothing.
- **Real money, small limits.** Swaps are on mainnet. Each trade is capped (`MAX_TRADE_USD`, $50 unless changed), and refused above the price-impact and slippage limits.
- **A risk check before every buy.** High-risk tokens need an explicit "I understand the risk" before an approve button exists.
- The question-answering agent can read, and can put a trade card in the chat when the user orders one. It cannot approve or send a trade.
- Voice can only ask for a trade card to be sent to the linked phone. Anyone in the room can talk to a speaker, so nothing said to Alexa is treated as approval.
- The wallet pages set a strict Content-Security-Policy, load nothing from other origins, and use no cookies or trackers.
- API keys live in `.env`, which is git-ignored. `.env.example` contains placeholders only. An RPC address can contain a provider key, so it is never logged.
- A green rating means "no major warning signs in the data we checked". It is never a promise.
