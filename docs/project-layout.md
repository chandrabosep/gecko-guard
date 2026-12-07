# Project layout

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
docs/alexa-setup.md  what to say, and the console, tunnel, beta-test and hosting steps
docs/alexa-reference.md  how the skill listens and answers, token names, screen cards, Fly.io, troubleshooting
docs/ask-anything.md     the question-answering agent, its tools and its guards
docs/coingecko-api.md    every Coingecko endpoint and what is taken from it
docs/solana.md           signing, Jupiter and wallet apps in detail
docs/research/ API research this build is based on
```
