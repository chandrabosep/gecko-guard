# Ask anything

Free text that is not a plain token check goes to an agent: Claude with a small set of tools over the Coingecko API (`src/agent/`). It needs `ANTHROPIC_API_KEY`; without one both front-ends keep to token checks.

| Ask | What the agent calls | Coingecko API behind it |
|---|---|---|
| "should I buy GRASS?", "why is BONK rated yellow?" | `check_token` | the full token check ([How Coingecko API is used](coingecko-api.md)): resolver, token info, pools, `coins/{id}`, top holders, supply breakdown |
| "compare BONK and WIF", "which is safer, JUP or RAY?" | `compare_tokens` (2 to 4 tokens) | the same check, once per token |
| "which tokens are called PEPE?" | `search_tokens` | `coins/list`, `onchain/search/pools`, `tokens/multi` |
| "what's trending on Solana today?" | `trending_solana` | `GET /onchain/networks/solana/trending_pools` |
| "how has JUP done this week?" | `token_price_history` | `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{day\|hour}` (Analyst plan); on the Demo plan the top pool's `pools/{pool}/ohlcv` |
| "top gainers on Solana?" | `solana_top_movers` | `GET /coins/markets?category=solana-ecosystem` |
| "top 3 Solana AI tokens?" | `solana_category_top` | `GET /coins/markets?category=artificial-intelligence` (and `ai-agents`), kept to the coins also in `category=solana-ecosystem` |
| "who made the most on WIF?" | `token_top_winners` | `GET /onchain/networks/solana/tokens/{mint}/top_traders` (Analyst plan) |
| "are whales buying or selling JUP?" | `token_whale_activity` | `GET /onchain/networks/solana/tokens/{mint}/trades` (Analyst plan) |
| "any new tokens on Solana today?" | `new_solana_tokens` | `GET /onchain/pools/megafilter` (Analyst plan) |
| "why is Jupiter moving? any news?" | `token_news` | `GET /news` and `GET /insights` (Analyst plan, listed coins) |
| "how is the market feeling?" | `market_mood` | `GET /global` and `GET /global/fear_and_greed_chart` |
| "what do I hold?", "am I up or down?" | `wallet_portfolio` | `GET /onchain/wallets/{address}/balances` and `/pnl` (Analyst plan), else RPC balances priced with `tokens/multi` and `simple/price` |
| "what did I trade this week?" | `wallet_recent_activity` | `GET /onchain/networks/solana/wallets/{address}/trades` (Analyst plan) |
| "buy $5 of it", "sell half of that" (about a token from the conversation) | `prepare_trade` | the token check and `simple/price`; then a Jupiter quote. Puts a trade card in the chat, nothing more |
| "what is a rug pull?", "how do wallets work?" | nothing | none: general education needs no data |

The model chooses the tools. The code decides what it may say:

- **The verdict is never the model's.** 🟢 / 🟡 / 🔴 exists only in the results of `check_token` and `compare_tokens`, which run the deterministic rule engine. A verdict emoji in an answer that the engine did not return in that turn is rejected.
- **Number guard** (`src/agent/guard.ts`). Every number in the answer has to appear in that turn's tool results or in the user's own message, allowing for formatting ("$1,312,345", "$1.31M", "1.3 million dollars") and for rounding to the precision the answer uses. Calculated or remembered figures fail. A failing draft is sent back to the model once with the offending numbers named; if the rewrite fails too, the user gets a fixed reply built from the engine's own summary. Small counts and a few everyday numbers (24 hours, a 12-word seed phrase, 100%) are let through.
- **No advice, no executing.** The same check rejects recommendations and promises ("you should buy", "is safe", "guaranteed"). The agent has no tool that signs, sends or executes anything, and none could: the server holds no key. "buy 1 SOL of BONK" never reaches it: an order that names its token is read by code and becomes a trade card directly. "should I buy X" is answered with the verdict and the reasons.
- **A trade card only when you order one.** `prepare_trade` exists for orders that lean on the conversation ("buy $5 of it"). The code, not the model, decides whether it runs: your own message for that turn must be an instruction to buy or sell (it starts with the order, after words like "ok" or "can you"), and must state the amount the model passed. "Should I buy it?" or an amount the model chose gets an error back and no card. What it produces is the same card a typed order gets, waiting for your approval in the wallet.
- **What happened is not what will happen.** Whale trades, top traders, news and the market mood come with a note saying so, and none of them can produce or change a verdict. News text is flattened and cut to length before the model sees it, and is treated as data.
- **Scope.** Crypto, Solana, tokens and wallet safety. "What's the weather?" gets a one-line redirect.
- **Limits.** At most 6 tool calls per message, 45 seconds overall, and 20 agent answers per chat per hour (token checks are not limited). Tool results are compact JSON, cached for a minute on top of the client's own cache. The three wallet tools are never cached, only work in a private Telegram chat, and only ever act on the chat that asked.
- **Voice shortcut.** Alexa gives an answer about six seconds. "Are whales buying or selling JUP?" is answered by one tool whose result reads one way only, so by voice the tool writes the sentence itself and the model is not asked (`src/agent/quick.ts`). The sentence passes the same number check as a model answer. If the tool has no sentence to give (the token was not found), the model takes the question as usual.
- **Memory.** The last 6 turns per chat are kept in memory for 30 minutes so that "and how has it done this week?" works. Nothing is written to disk.

In Telegram, `BONK`, `is WIF safe?` and `/check PEPE` still answer with the verdict card, which is faster and has the buttons. An agent answer that used Coingecko data carries the attribution line, and a **Full report** button for each token it checked.

Models are set in `.env`: `AGENT_MODEL` (default `claude-opus-5-5`) for Telegram and `AGENT_VOICE_MODEL` (default `claude-haiku-5-5`) for Alexa. The system prompt and tool definitions are a fixed prefix marked for prompt caching. On models that support it, requests opt in to Anthropic's server-side refusal fallback.
