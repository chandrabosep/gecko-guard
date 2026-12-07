# How Coingecko API is used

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
| Analyst plan only | `GET /onchain/networks/solana/tokens/{mint}/holders_chart?days=30` | the holder count day by day, reduced to its change over 7 and 30 days. Shown on the card and scored when holders are leaving. A one-day step in the chart is treated as a recount in the data and ignored |
| Ask anything: what is trending | `GET /onchain/networks/solana/trending_pools` | the tokens in the trending pools: price, 24h change, 24h volume, trades, pool size and age |
| Ask anything: price history | `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe}` (Analyst plan), else `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | daily or hourly candles, reduced to start and end price, change, high, low, volume, best and worst day |
| Alexa: the tokens named in hints | `GET /coins/markets?category=solana-meme-coins` | the names of the largest coins that are one plain, sayable word ("for example: is … safe?") |
| Ask anything: biggest movers | `GET /coins/markets?category=solana-ecosystem` | 24h and 7d change of the 250 largest listed Solana-ecosystem coins, sorted into gainers and losers |
| Ask anything: who made the most on a token | `GET /onchain/networks/solana/tokens/{mint}/top_traders` (Analyst plan) | the wallets with the most profit taken: what each bought and sold, and whether it still holds |
| Ask anything: are whales buying or selling | `GET /onchain/networks/solana/tokens/{mint}/trades` (Analyst plan) | the last 24 hours of trades above a dollar floor across all pools: big buys against big sells, and the largest single trades |
| Ask anything: what is new on Solana | `GET /onchain/pools/megafilter?networks=solana` (Analyst plan) | pools created in the last N hours with at least $20K in them, $20K traded and 500 holders, most traded first. Pools that under 50 wallets trade in are dropped |
| Ask anything: news on a coin | `GET /news?coin_id=…` and `GET /insights?coin_id=…` (Analyst plan, listed coins) | headlines with their source, and Coingecko's own short summaries of what happened |
| Ask anything: the market's mood | `GET /global` and `GET /global/fear_and_greed_chart?days=30` (Analyst plan) | the fear and greed index today, a week ago and a month ago, the total market value and its 24h change |
| Portfolio: profit and loss | `GET /onchain/wallets/{address}/pnl?networks=solana` (Analyst plan) | the average price paid for each token bought in a swap, and the profit already taken by selling. The gain on a holding is today's value against that buy price |
| Ask anything: what did I trade | `GET /onchain/networks/solana/wallets/{address}/trades` (Analyst plan) | the wallet's swaps in the last 7 days: what was given, what was received, the value and when |
| Start-up | `GET /key` | how much of the month's API allowance is left, written to the log (a warning under 10%) |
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
- **Ask anything** (`src/agent/`): Claude picks which of the endpoints above to call through its tools and writes the answer. Every number it states has to be in the Coingecko data fetched for that answer, and a verdict only ever comes from the rule engine. Details in [Ask anything](ask-anything.md).
- **Voice** (`src/alexa/voice.ts`): the same verdict and facts, spoken. Built from a fixed template with no model involved.
- **Token names for speech recognition** (`src/alexa/tokenHints.ts`, `src/alexa/trending.ts`): API names and tickers are turned into sayable words by rule. They only help Alexa hear a name; which token that name means is still decided by the lookup above.
- **Trades** (`src/trade/`): the same resolver picks the token and the same rule engine rates it before every buy. Coingecko's prices do the money conversion and set the value that is checked against the trade limit. Jupiter supplies the swap quote; its numbers are shown next to Coingecko's, never mixed with them.

The demo/pro switch (`COINGECKO_PLAN`) selects the host and the key header. Every Analyst-plan call is skipped on the Demo plan and the feature built on it is left out without an error, so the bot runs on either. The client adds timeouts, a small TTL cache and backoff on HTTP 429.

**The risk rating is Gecko Guard's own analysis. It is not a Coingecko rating and not financial advice.**

Data: Powered by [Coingecko API](https://www.coingecko.com/en/api/)
