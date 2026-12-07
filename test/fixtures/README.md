# Test fixtures

`http/` and `http-pro/` hold real API responses recorded by `scripts/record-fixtures.ts`. The tests replay them through the real client, normalizer, resolver and risk engine, so no network or API key is needed. The two sets are recorded separately and never overwrite each other.

| Set | Command | What it covers |
|---|---|---|
| `http/` | `pnpm fixtures:record` | Ticker disambiguation for PEPE, and the full check for four tokens. Works without a key |
| `http-pro/` | `pnpm fixtures:record:pro` | The full check for six tokens on the Pro plan, including the Analyst-only `top_holders` and `coins/{id}/supply_breakdown` calls. Needs `COINGECKO_PLAN=pro` |

## `http/`

- `http/manifest.json` lists each recorded request, the file holding its response, when it was recorded and from where.
- Bodies are stored as received. The one exception is `/coins/list`, which is about 4 MB and is filtered to the symbols the tests use (`pepe`, `bonk`).
- Nothing in `http/` is written by hand.

**Source of the current recording.** No CoinGecko key was available when these were recorded, so the script used keyless public sources that return the same JSON shape: the GeckoTerminal public API for `/onchain/*` paths and the keyless CoinGecko API for the rest. Run `pnpm fixtures:record` with `COINGECKO_API_KEY` set to re-record from the real CoinGecko API. Token data changes, so expect to update the exact numbers asserted in `test/*.fixtures.test.ts` after re-recording.

## `http-pro/`

Recorded from the CoinGecko API with the hackathon Pro key. Tokens, and what each one is there to show (`http-pro/manifest.json` has the addresses):

- `jup`: big wallets nothing in the API identifies (no holder labels, empty supply breakdown).
- `orca`: the biggest wallet is named in CoinGecko's supply breakdown ("Orca Community Treasury Wallet").
- `trump`: one unlabelled wallet with about 70% of the supply, listed as non-circulating.
- `pepeFake`: the fake PEPE again, now with the holder list and the number of wallets that traded.
- `jordglob`: an unlisted token from the trending list on recording day, with 24h volume hundreds of times the money in its pools.
- `bluai`: an unlisted token whose 24h volume came from 8 wallets.

Bodies are stored as received and nothing is written by hand. Expect to update the numbers in `test/risk.pro.fixtures.test.ts` after re-recording.

Files 31 to 36 are the 30-day holder charts (`tokens/{mint}/holders_chart?days=30`) of the same six tokens. They were added on 7 Dec 2026, three days after the rest, so their last points are later than the set's recording time.

## `analyst/`

Responses from the Analyst-plan endpoints behind the newer agent tools, recorded live on 7 Dec 2026 for `test/analyst.test.ts`. Values are as received; the lists are cut down and unused fields removed:

- `top-traders-wif.json`: `tokens/{mint}/top_traders` for WIF, first 4 traders.
- `token-trades-jup.json`: `tokens/{mint}/trades` for JUP, trades of $10K or more in 24 hours, first 14.
- `new-pools.json`: `pools/megafilter` for Solana pools up to a week old, first 8 pools with their base tokens.
- `news-jup.json`, `insights-jup.json`: `/news` and `/insights` for Jupiter.
- `global.json`, `fear-greed-30d.json`: `/global` (a few fields) and `/global/fear_and_greed_chart?days=30`.
- `wallet-trades.json`: `wallets/{address}/trades`, two swaps of a public trading-bot wallet.

## `top_holders_sample.json`

`top_holders_sample.json` is the exception to "recorded": it was written before a key was available and contains only the two rows quoted in `docs/research/coingecko.md`. It is used to test the liquidity-pool filter and nothing else. Real top-holder responses are in `http-pro/`.

## `solana/`

Recorded live on 5 Dec 2026 and stored as received, for the wallet, portfolio and trading tests:

- `jupiter-order-sol-bonk.json`: Jupiter `GET /swap/v2/order` for 0.01 SOL to BONK with a taker, so it includes the unsigned transaction. The taker is a large public exchange wallet; the transaction is unsigned and long expired.
- `jupiter-quote-sol-bonk.json`: the same request without a taker (a quote, no transaction).
- `jupiter-order-insufficient-funds.json`: the same request for an empty wallet (`errorCode: 1`, no transaction).
- `coingecko-simple-price.json`: `GET /simple/price?ids=solana,usd-coin&vs_currencies=inr,usd`.
- `coingecko-wallet-balances.json`: `GET /onchain/wallets/{address}/balances?networks=solana` (Analyst plan) for the same public wallet, with the `balances` list cut from 50 rows to 8.

The trade tests do not replay these through HTTP: Jupiter, the RPC node and CoinGecko are stand-ins there, and the wallets are Ed25519 keypairs generated for each test run (`test/helpers/solana.ts`). No real key is in this repository.
