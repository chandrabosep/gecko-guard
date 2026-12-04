# Test fixtures

`http/` holds real API responses recorded by `scripts/record-fixtures.ts` (`pnpm fixtures:record`). The tests replay them through the real client, normalizer, resolver and risk engine, so no network or API key is needed.

- `http/manifest.json` lists each recorded request, the file holding its response, when it was recorded and from where.
- Bodies are stored as received. The one exception is `/coins/list`, which is about 4 MB and is filtered to the symbols the tests use (`pepe`, `bonk`).
- Nothing in `http/` is written by hand.

**Source of the current recording.** No CoinGecko key was available when these were recorded, so the script used keyless public sources that return the same JSON shape: the GeckoTerminal public API for `/onchain/*` paths and the keyless CoinGecko API for the rest. Run `pnpm fixtures:record` with `COINGECKO_API_KEY` set to re-record from the real CoinGecko API. Token data changes, so expect to update the exact numbers asserted in `test/*.fixtures.test.ts` after re-recording.

`top_holders_sample.json` is the exception to "recorded": the top-holders endpoint needs the Analyst plan, so this file contains only the two rows quoted in `docs/research/coingecko.md`. It is used to test the liquidity-pool filter and nothing else.
