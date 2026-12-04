# CoinGecko API research (Long Tail hackathon, Consumer Apps track)

Researched 4 Dec 2026 against the live docs (`docs.coingecko.com`, its `llms.txt`, and the two OpenAPI specs `/openapi-specs/pro-api.json` and `/openapi-specs/demo-api.json`), the Builder Kit site and its GitHub source, and live calls.

**How to read the verification tags**

- **[live]** I called it on 4 Dec 2026 and saw the response. Three routes were used, because we have no key yet:
  - keyless `https://api.coingecko.com/api/v3` (no key)
  - the Builder Kit's hosted proxy `https://faint-thicket-5vqq.here.now/api/cg/...`, which forwards to `pro-api.coingecko.com` with the kit's own key (so these are real Pro responses)
  - GeckoTerminal's public API `https://api.geckoterminal.com/api/v2` (same JSON shape as `/onchain`, used only for pool search)
- **[spec]** Taken from the OpenAPI spec or docs page, not called.
- **[unverified]** Could not confirm. Check before relying on it.

Not verified at all: anything that needs our own Demo or Analyst key (`/key`, real rate-limit behaviour, per-endpoint cache times; the docs pages render "Cache / Update Frequency" with empty values).

Naming note: the docs and brand site now write "Coingecko" (lower-case g). Attribution strings below are quoted as the guide writes them.

---

## 1. Base URLs, auth, limits

| | Demo (free) | Pro / Analyst (hackathon key) |
|---|---|---|
| Base URL | `https://api.coingecko.com/api/v3` | `https://pro-api.coingecko.com/api/v3` |
| Header (recommended) | `x-cg-demo-api-key: KEY` | `x-cg-pro-api-key: KEY` |
| Query param alternative | `x_cg_demo_api_key=KEY` | `x_cg_pro_api_key=KEY` |
| Onchain (GeckoTerminal) data | same base + `/onchain/...` | same base + `/onchain/...` |
| Rate limit | 100 calls/min | Analyst: 500 calls/min |
| Monthly credits | 10k | Analyst: 500k |
| Endpoints | 65+ | 100+ |

Sources: auth pages and "Errors & Rate Limits" (Demo 100/min, raised from 30 on 17 May 2026); pricing page for credits; the hackathon listing states the complimentary key is "Analyst plan access (500k calls, 500RPM), free until 31 Dec".

Rules that affect code:

- Key type and host must match. A Pro key on `api.coingecko.com` returns error `10010`; a Demo key on `pro-api` returns `10011`. Make the base URL and header name config values so switching Demo to Analyst is a two-line env change.
- A successful (HTTP 200) call costs 1 credit. Failed calls cost no credits but **still count toward the per-minute limit**.
- Errors: `401` missing/invalid key, `429` rate limit, `10005` endpoint not on your plan, `10014` bad query param.
- Keyless (no key) is IP rate limited and patchy. **[live]** I got `429` after about 6 calls in a few seconds, and `401 "Requests without API key are not allowed for this endpoint"` on `/onchain/search/pools`, `/onchain/.../tokens/{addr}/info` and `/onchain/.../tokens/{addr}/pools`, while `/search`, `/coins/list`, `/coins/solana/contract/{addr}`, `/simple/token_price/solana` and `/onchain/.../tokens/{addr}` returned 200. Do not build on keyless.
- `GET /key` (Pro only) returns `plan`, `rate_limit_request_per_minute`, `monthly_call_credit`, `current_remaining_monthly_calls`. **[spec]** Call it once at boot to confirm which plan the key really has.
- SDKs: TypeScript `@coingecko/coingecko-typescript` (`new Coingecko({ proAPIKey, environment: "pro" })` or `demoAPIKey` + `"demo"`), Python `coingecko-sdk`. Method names are not predictable from paths; each endpoint's docs page has an "SDK Examples" block (append `.md` to any docs URL for a plain-text version).

Hackathon access facts: claim the Analyst key at `https://tally.so/r/4arjxO` **by 12 Dec 23:59 UTC**; it covers REST and WebSocket, not webhooks; it expires 31 Dec 2026.

---

## 2. Endpoints

IDs to know: for Solana both the CoinGecko asset platform id and the GeckoTerminal network id are `solana` (they differ on other chains, e.g. `ethereum` vs `eth`). Wrapped SOL mint: `So11111111111111111111111111111111111111112`.

Shape differences: CoinGecko-side endpoints return plain JSON with **numbers**. `/onchain` endpoints return JSON:API (`data.attributes`, `relationships`, `included`) with most numerics as **strings**, often with 40+ decimal digits. Parse defensively.

### Plan availability at a glance

| Need | Endpoint | Demo | Analyst |
|---|---|---|---|
| Search coins by name/ticker | `/search` | yes | yes |
| Coin id ↔ mint map | `/coins/list?include_platform=true` | yes | yes |
| Coin by mint | `/coins/solana/contract/{mint}` | yes | yes |
| Coin details | `/coins/{id}` | yes | yes |
| Market data for many coins / by symbol | `/coins/markets` | yes | yes |
| Price by mint (CoinGecko aggregate) | `/simple/token_price/solana` | yes | yes |
| Price by mint (onchain) | `/onchain/simple/networks/solana/token_price/{mints}` | yes, 30 addrs | yes, 100 addrs |
| Token security + metadata | `/onchain/networks/solana/tokens/{mint}/info` | yes | yes |
| Token market data (+ top pools) | `/onchain/networks/solana/tokens/{mint}` | yes | yes |
| Many tokens in one call | `/onchain/networks/solana/tokens/multi/{mints}` | yes, 30 addrs | yes, 50 addrs |
| Search pools/tokens | `/onchain/search/pools` | yes, 10 pages | yes |
| Top pools for a token | `/onchain/networks/solana/tokens/{mint}/pools` | yes, 10 pages | yes |
| Pool detail | `/onchain/networks/solana/pools/{pool}` | yes | yes |
| Pool OHLCV | `/onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | yes (no `second` timeframe) | yes |
| Pool trades | `/onchain/networks/solana/pools/{pool}/trades` | yes (no cursor/`per_page`/`trading_period`) | yes |
| **Top holders** | `/onchain/networks/solana/tokens/{mint}/top_holders` | **no** | yes |
| **Holders history** | `.../tokens/{mint}/holders_chart` | **no** | yes |
| **Token OHLCV (no pool lookup)** | `.../tokens/{mint}/ohlcv/{timeframe}` | **no** | yes |
| **Token trades across pools** | `.../tokens/{mint}/trades` | **no** | yes |
| **Top traders** | `.../tokens/{mint}/top_traders` | **no** | yes |
| **Pool megafilter** | `/onchain/pools/megafilter` | **no** | yes |
| **Wallet balances / PnL / trades** | `/onchain/wallets/{addr}/balances`, `/pnl`, `/onchain/networks/solana/wallets/{addr}/trades` | **no** | yes |
| Usage check | `/key` | **no** | yes |

"Demo yes" comes from the Demo endpoint list and Demo spec **[spec]**; I could not test with a Demo key. Each endpoint section below says how it was checked. Not called at all: `/key`, the wallet endpoints, pool trades, and `/onchain/search/pools` on the Pro host.

### 2.1 Search coins by name/ticker — `GET /search?query=pepe` [live]

One param: `query`. Returns `coins[]` (25 max seen), sorted by market cap, plus `rwas`, `exchanges`, `categories`, `nfts`.

```json
{"coins":[{"id":"pepe","name":"Pepe","api_symbol":"pepe","symbol":"PEPE","market_cap_rank":51,
           "thumb":"https://coin-images.coingecko.com/coins/images/29850/thumb/pepe-token.jpeg","large":"..."}]}
```

Limits: it is cross-chain and gives **no platform or contract address**, and it is fuzzy (`pepe` also returns PEPECAT, PORK, ZEUS). It only knows CoinGecko-listed coins. Use it for name lookup, not for Solana disambiguation on its own.

### 2.2 Mint ↔ CoinGecko coin

**a) `GET /coins/list?include_platform=true` [live]** — full id map in one response (3.8 MB, 21,071 coins, 7,021 with a `solana` platform). Cache it daily and build two local indexes: `mint → coin id` and `symbol → [coins on Solana]`.

```json
{"id":"pepecoin-on-sol","symbol":"pepe","name":"PEPECOIN on SOL","platforms":{"solana":"3tS6fbLh2P8tzxXuqCiHZpZhsxJpmrR3Xb9psmypnp69"}}
```

Today 10 CoinGecko-listed coins have symbol `pepe` and a Solana mint.

**b) `GET /coins/solana/contract/{mint}` [live]** — same payload as `/coins/{id}`. For a mint CoinGecko does not list it returns `404 {"error":"coin not found"}`, which is a clean "not CoinGecko-listed" check.

**c) Every onchain token object carries `coingecko_coin_id`** (null when not listed) **[live]**. This is the cheapest listed-or-not signal because you are already calling those endpoints.

### 2.3 Coin details — `GET /coins/{id}` [live via the contract route]

Params: `localization=false`, `tickers=false`, `market_data=true`, `sparkline=false` keep it small (35 KB for BONK). `community_data` and `developer_data` params are dead: those objects were removed on 28 Aug 2026.

Fields worth using:

- Identity: `id`, `symbol`, `name`, `web_slug`, `asset_platform_id`, `platforms`, `detail_platforms.solana.{decimal_place,contract_address,geckoterminal_url}`, `image`, `links.homepage`, `links.twitter_screen_name`
- Plain-English material: `description.en` (CoinGecko-reviewed; may contain `\r\n`), `categories[]` (e.g. `"Meme"`, `"Solana Meme"`, `"Dog-Themed"`)
- **`public_notice`** (HTML string) and `additional_notices[]`. Live example on BONK today: *"BonkDAO treasury was drained of ~$20M via a passed malicious governance proposal..."*. Surface this in the verdict.
- Rank and attention: `market_cap_rank`, `watchlist_portfolio_users`, `sentiment_votes_up_percentage`
- `market_data`: `current_price.usd`, `market_cap.usd`, `fully_diluted_valuation.usd`, `total_volume.usd`, `price_change_percentage_24h` / `_7d` / `_14d` / `_30d` / `_60d` / `_200d` / `_1y`, `price_change_percentage_1h_in_currency.usd`, `ath.usd`, `ath_change_percentage.usd`, `ath_date.usd`, `atl_date.usd`, `circulating_supply`, `total_supply`, `max_supply`, `last_updated`
- `genesis_date` exists but was `null` for BONK; do not depend on it. The live response also had `listing_timestamp`, `listing_price`, `listing_source` (null/empty for BONK, and not in the spec) **[unverified meaning]**.

**`GET /coins/markets?vs_currency=usd&symbols=pepe&include_tokens=all&price_change_percentage=24h,7d` [live]** returns every listed coin with that symbol in one call (19 for `pepe`, all chains) with `current_price`, `market_cap`, `market_cap_rank`, `total_volume`, `price_change_percentage_24h`, `price_change_percentage_7d_in_currency`. No platform info, so join to 2.2a. `include_tokens=all` only works with `symbols`, max 50 symbols. Also accepts `ids=` (max 250).

### 2.4 Token info (security) — `GET /onchain/networks/solana/tokens/{mint}/info` [live]

No query params. This is the core risk call. Real response for a non-listed "PEPE" (`PEPEqnuu...X55m`), trimmed:

```json
{"data":{"id":"solana_PEPEqnuuCDbBC89p1u9vpnP1KQ2oj1xTcQBsjt9X55m","type":"token","attributes":{
  "name":"Pepe","symbol":"PEPE","decimals":4,"coingecko_coin_id":null,
  "websites":[],"twitter_handle":null,"telegram_handle":null,"description":"PEPE is a community-driven meme token...",
  "gt_score":54.38961038961039,
  "gt_score_details":{"pool":25.714,"transaction":64.0,"creation":100.0,"info":20.0,"holders":81.25},
  "gt_verified":false,"categories":["The Boys Club","Pepe"],
  "holders":{"count":28832,"distribution_percentage":{"top_10":"42.3259","11_20":"5.6064","21_40":"6.585","rest":"45.4827"},
             "last_updated":"2026-12-04T15:59:23Z"},
  "mint_authority":"yes","freeze_authority":"no","is_honeypot":"unknown","is_nsfw":false,
  "developer_address":"2wJA5x1y...","developer_holding_percentage":"0.0"}}}
```

Observed value sets:

- `mint_authority`, `freeze_authority`: `"yes"`, `"no"`, or `null` (null on a 43-holder token)
- `is_honeypot`: `"unknown"` on all four Solana tokens checked. Treat it as not available on Solana.
- `gt_score`: 0 to 100 float. CoinGecko's support article (read through a page summariser, so treat the wording as approximate) gives bands of 70 to 100 healthy, 50 to 70 middle, 0 to 50 low, and says weights are not published. **BONK scored 59.8 today**, so GT Score alone must not decide red/yellow/green.
- `gt_score_details.creation` was `0.0` for a token launched yesterday and `100.0` for tokens 2+ months old. Useful as a coarse age signal.
- `launchpad_details` (pump-style tokens only): `{"graduation_percentage":100.0,"completed":true,"completed_at":"2026-12-03T20:12:33.000Z","migrated_destination_pool_address":"..."}`. `completed_at` is a real timestamp to use for age.
- `holders` is Beta. Solana buckets are `top_10`, `11_20`, `21_40`, `rest`, based on total supply and **including LP, CEX and treasury wallets**.

Docs warning: name, image, description and socials here are **unvetted** unless `gt_verified: true` or the token is CoinGecko-listed. For a listed token, take the description from `/coins/{id}` instead.

### 2.5 Token market data — `GET /onchain/networks/solana/tokens/{mint}` [live]

Params: `include=top_pools`, `include_composition` **[spec]**, `include_inactive_source`.

`data.attributes`: `name`, `symbol`, `decimals`, `image_url`, `coingecko_coin_id`, `price_usd`, `fdv_usd`, `market_cap_usd` (**null unless CoinGecko-verified**), `total_reserve_in_usd`, `volume_usd.h24`, `total_supply`, `normalized_total_supply`, `launchpad_details`.

With `include=top_pools`, `included[]` holds full pool objects (BONK returned 3): `address`, `name`, `pool_created_at`, `reserve_in_usd`, `volume_usd.{m5..h24}`, `price_change_percentage.{m5,m15,m30,h1,h6,h24}`, `transactions.{m5..h24}.{buys,sells,buyers,sellers,unique_traders}` (`unique_traders` is live but not in the spec), and `relationships.dex.data.id`.

```json
{"address":"31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777","name":"Bonk / USDC","pool_created_at":"2026-05-01T01:08:20Z",
 "reserve_in_usd":"186169.5554","volume_usd":{"h24":"311735.291265511"},"price_change_percentage":{"h1":"-0.41","h24":"-6.17"},
 "transactions":{"h24":{"buys":1123,"sells":1139,"buyers":223,"sellers":269,"unique_traders":379}}}
```

**Batch version: `GET /onchain/networks/solana/tokens/multi/{mint1,mint2,...}?include=top_pools` [live]** — same attributes for up to 50 mints (30 on Demo), one top pool each. Unknown addresses are silently dropped. This is the workhorse for ranking candidates.

### 2.6 Search pools/tokens — `GET /onchain/search/pools` [live via GeckoTerminal public API; Pro route not called]

Params: `query` (token name, symbol, token address or pool address), `network=solana`, `include=base_token,quote_token,dex`, `page`. 20 pools per page.

Returns **pools, not tokens**. Each pool has the pool attributes from 2.5; `included[]` has token objects `{address,name,symbol,decimals,image_url,coingecko_coin_id}` and dex objects. To get candidate tokens, walk the pools, resolve `relationships.base_token` and `quote_token` against `included`, and dedupe by address.

It is fuzzy: `query=pepe&network=solana` returned PEPE, Pepe, PEPECAT, PURPE, TOAD, DOPE, QEPE. Filter on exact symbol/name yourself. The token can sit on the quote side too (e.g. `GROYPER / PEPE`).

### 2.7 Top pools for a token — `GET /onchain/networks/solana/tokens/{mint}/pools` [live]

Params: `include=base_token,quote_token,dex`, `sort` (`h24_volume_usd_liquidity_desc` default, `h24_tx_count_desc`, `h24_volume_usd_desc`), `page`, `include_gt_community_data=true`, `include_inactive_source`.

20 pools per page. Extra fields beyond 2.5: `token_price_usd`, and with the community flag `sentiment_vote_positive_percentage`, `sentiment_vote_negative_percentage`, `community_sus_report` (all 0 on the token checked).

### 2.8 Pool detail — `GET /onchain/networks/solana/pools/{pool}` [live]

Params: `include=base_token,quote_token,dex`, `include_volume_breakdown=true`, `include_composition=true`.

Adds to the pool object: `base_token_balance`, `base_token_liquidity_usd`, `quote_token_balance`, `quote_token_liquidity_usd` (composition), `buy_volume_usd`, `sell_volume_usd`, `net_buy_volume_usd` per window (volume breakdown), `pool_fee_percentage`, `locked_liquidity_percentage` (updated daily; **was `null` on the Solana pool checked**, so do not count on LP-lock data for Solana).

```json
{"reserve_in_usd":"47800.8907","base_token_liquidity_usd":"23290.53","quote_token_liquidity_usd":"24510.35",
 "buy_volume_usd":{"h24":"85415.67"},"sell_volume_usd":{"h24":"83619.22"},"net_buy_volume_usd":{"h24":"1796.45"},
 "locked_liquidity_percentage":null}
```

`GET /onchain/networks/solana/pools/{pool}/info` **[live]** returns token-info objects (same fields as 2.4) for both tokens of a pool in one call.

### 2.9 Holders (Analyst+)

**`GET .../tokens/{mint}/top_holders?holders=10` [live]** — `holders` max 40 on Solana; `include_pnl_details=true` adds PnL fields **[spec]**.

```json
{"data":{"type":"top_holder","attributes":{"last_updated_at":"2026-12-04T15:59:23.251Z","holders":[
  {"rank":1,"address":"GpMZ...xFbL","label":null,"amount":"46758311693.8597","percentage":"13.2234","value":"149474.07"},
  {"rank":5,"address":"HBfk...pMUt","label":"LP","amount":"9805896379.7129","percentage":"2.7731","value":"31346.88"}]}}}
```

`label` is `"LP"` for liquidity pool accounts, otherwise mostly `null`. The kit's screener computes "top 10 excluding LP" by dropping rows whose label matches `LP`. Beta data. Section 7.1 lists every label seen with our own key: none identifies a team, treasury, locked or exchange wallet.

**`GET .../tokens/{mint}/holders_chart?days=7|30|max` [live]** — `data.attributes.token_holders_list` = `[["2026-11-28T01:03:17.625Z", 29717], ...]`. Good for "holders are leaving" and, with `days=max`, a rough first-seen date.

Demo fallback: `holders.count` and `distribution_percentage` from token info (2.4), which include LP wallets.

### 2.10 Security/risk fields that exist, in one place

| Field | Where | Notes |
|---|---|---|
| `mint_authority`, `freeze_authority` | token info | `"yes"`/`"no"`/null |
| `gt_score`, `gt_score_details.{pool,transaction,creation,info,holders}` | token info | 0 to 100 |
| `gt_verified` | token info | boolean |
| `coingecko_coin_id` | every onchain token object | null = not listed |
| `holders.count`, `holders.distribution_percentage.top_10` | token info | Beta |
| `developer_address`, `developer_holding_percentage` | token info | |
| `is_honeypot` | token info | `"unknown"` on Solana |
| `is_nsfw` | token info | name/symbol keyword match |
| `launchpad_details` | token info, token data, pool | bonding-curve status |
| `locked_liquidity_percentage` | pool detail | null on Solana pool tested |
| `community_sus_report`, sentiment votes | token pools with `include_gt_community_data=true` | |
| `public_notice`, `additional_notices` | `/coins/{id}` | CoinGecko-listed only |
| `is_anomalous` | trades | per trade |

Megafilter `checks`: `good_gt_score` (GT Score ≥ 75), `on_coingecko`, `has_social`, `no_honeypot` (**not supported on Solana**). Megafilter also filters on `reserve_in_usd_min`, `h24_volume_usd_min`, `pool_created_hour_min/max`, `holder_count_min`, `top_10_holders_percentage_max`, buy/sell tax, but **cannot filter by token symbol or base token**, so it is not a disambiguation tool.

I found no bundler/sniper/insider field, no LP-burn field and no token creation timestamp in the spec or in any live response.

### 2.11 OHLCV

- Pool: `GET /onchain/networks/solana/pools/{pool}/ohlcv/{day|hour|minute|second}` **[live]**. Params: `aggregate` (day 1; hour 1/4/12; minute 1/5/15; second 1/15/30), `limit` (default 100, max 1000), `before_timestamp`, `currency=usd|token`, `token=base|quote|{address}`, `include_empty_intervals`. `second` is paid-only.
- Token (Analyst+): `GET /onchain/networks/solana/tokens/{mint}/ohlcv/{timeframe}` **[live]** — same params, uses the token's most liquid pool, so no pool lookup.

```json
{"data":{"attributes":{"ohlcv_list":[[1796342400,3.3117e-06,3.3758e-06,3.1684e-06,3.1967e-06,90631.72]]}},
 "meta":{"base":{"symbol":"PEPE","coingecko_coin_id":null,"address":"PEPEqnuu..."},"quote":{"symbol":"SOL","coingecko_coin_id":"wrapped-solana"}}}
```

Rows are `[unix_seconds, open, high, low, close, volume_usd]`, **newest first**, as numbers. Max 6 months per call.

### 2.12 Price by token address

- Onchain: `GET /onchain/simple/networks/solana/token_price/{mints}?include_market_cap=true&mcap_fdv_fallback=true&include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true` **[live]**. Works for any token with a pool.

```json
{"data":{"type":"simple_token_price","attributes":{
  "token_prices":{"B5WT...2R6B":"0.000432937646182213..."},"market_cap_usd":{"B5WT...2R6B":"432937.6461822138"},
  "h24_volume_usd":{"B5WT...2R6B":"133658.230921893"},"h24_price_change_percentage":{"B5WT...2R6B":"-4.293939623821914"},
  "total_reserve_in_usd":{"B5WT...2R6B":"130294.9736..."}}}}
```

- CoinGecko aggregate (listed coins only): `GET /simple/token_price/solana?contract_addresses={mints}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true&include_last_updated_at=true` **[live]** → `{"B5WT...2R6B":{"usd":0.00043326,"usd_market_cap":433264.24,"usd_24h_vol":62511.26,"usd_24h_change":-3.47,"last_updated_at":1796400058}}`. Supports other fiat via `vs_currencies`.

### 2.13 Trades and traders (Analyst+)

- `GET .../tokens/{mint}/trades?trading_period=1d|7d|30d&per_page=300&trade_volume_in_usd_greater_than=` **[live]** → rows with `kind` (`buy`/`sell`), `volume_in_usd`, `block_timestamp`, `tx_hash`, `tx_from_address`, `pool_address`, `is_anomalous`; cursor paging via `meta.next_cursor`.
- `GET .../tokens/{mint}/top_traders?traders=10&sort=realized_pnl_usd_desc` **[live]** → `address`, `realized_pnl_usd`, `total_buy_usd`, `total_sell_usd`, buy/sell counts, `explorer_url`. Beta; only tokens created after 1 Sep 2023; no stablecoins or wSOL.

For a beginner verdict, pool `transactions.h24` buys vs sells and `buy_volume_usd` vs `sell_volume_usd` (2.8) give sell pressure without these.

### 2.14 Wallet (Analyst+, for the sell flow) [spec + kit docs, not called]

`GET /onchain/wallets/{address}/balances?networks=solana` returns the wallet's top 50 holdings by value, already priced, with 24h change and pool liquidity (native SOL appears with address `11111111111111111111111111111111`; a null `value_usd` means the token could not be valued, typical of look-alike tokens). `GET /onchain/wallets/{address}/pnl?networks=solana` gives realized/unrealized PnL per token.

---

## 3. Recommended call sequences

### (a) "Explain token X" (input already resolved to a mint)

Run 1 to 3 in parallel.

1. `GET /onchain/networks/solana/tokens/{mint}/info` — identity, GT Score, authorities, holders, dev holding, launchpad status, `coingecko_coin_id`.
2. `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` — price, FDV, `total_reserve_in_usd`, 24h volume, top pools with tx counts and price change.
3. `GET /onchain/networks/solana/tokens/{mint}/pools?include=dex&include_gt_community_data=true` — up to 20 pools: oldest `pool_created_at`, pool count, liquidity spread, community reports.
4. If `coingecko_coin_id` is set: `GET /coins/{id}?localization=false&tickers=false&sparkline=false` — reviewed description, categories, rank, 7d/30d/1y change, ATH drawdown, `public_notice`.
5. Analyst only: `GET .../tokens/{mint}/top_holders?holders=40` — top-10 share with `label: "LP"` rows removed.
6. Optional, not listed tokens: token OHLCV `day?limit=30` (Analyst) or pool OHLCV on the top pool (Demo) for a 7d/30d trend, since `/coins/{id}` is unavailable.

Cost: 3 calls (unlisted, Demo) to 5 calls (listed, Analyst). Cache by mint for a few minutes; cache `/coins/{id}` descriptions for hours.

**Field → risk signal**

| Signal | Field(s) | Suggested reading (our rules, not CoinGecko's) |
|---|---|---|
| Recognised asset | `coingecko_coin_id` not null; `market_cap_rank`; `gt_verified` | Listed + ranked is the strongest "this is the real one" signal |
| Can supply be inflated | `mint_authority` | `"yes"` = red flag for a memecoin (expected for issuer-run tokenized stocks) |
| Can my tokens be frozen | `freeze_authority` | `"yes"` = red flag, same caveat |
| Can I get out (liquidity) | token `total_reserve_in_usd`; top pool `reserve_in_usd` | Kit uses < $10K as "can't really be sold"; scale your thresholds to trade size |
| Is anyone trading | `volume_usd.h24`; `transactions.h24.{buys,sells,buyers,sellers}` | Tiny trader counts with large volume suggests wash trading |
| Sell pressure | `sells` vs `buys`, `sellers` vs `buyers`; `sell_volume_usd` vs `buy_volume_usd`; `price_change_percentage.h1/h6/h24` | |
| Whale concentration | `holders.distribution_percentage.top_10`; `top_holders` ex-LP | Kit flags > 50%; screener hard-gates > 60% ex-LP |
| Few holders | `holders.count` | Double-digit counts = effectively private token |
| Insider risk | `developer_holding_percentage` | Screener gates at > 20% |
| How new | min `pool_created_at` across pools; `launchpad_details.completed_at`; `gt_score_details.creation`; first point of `holders_chart?days=max` | No token creation timestamp exists. A single top pool is misleading: BONK's top pool was created 2026-05-01 although the token dates from 2022 |
| Not yet graduated | `launchpad_details.completed == false`, `graduation_percentage` | Still on a bonding curve |
| Overall health | `gt_score` | Supporting evidence only (BONK = 59.8) |
| Known incidents | `public_notice`, `additional_notices` | Show verbatim (strip HTML) |
| Unvetted story | `description` from token info when not listed and not `gt_verified` | Tell the user it is self-reported, or omit |
| Community flags | `community_sus_report` | |

Skip `is_honeypot` on Solana (always `"unknown"` in tests).

**Trap found in live data:** pool `reserve_in_usd` can look healthy while the token is not. Mint `FapHHLT2...y8ir` ("PEPE") has a pool showing **$3.9M** reserve and $219K 24h volume, but the token's `total_reserve_in_usd` is **$84**, it has **43 holders**, top 10 hold **99.9997%**, and the pool had **15 trades** in 24h. Always combine token-side reserve, holder count and trade counts; never rank on pool reserve or volume alone.

### (b) Disambiguate a ticker into ranked candidates

0. Classify input. Base58, 32 to 44 chars → it is a mint, go to (a). Otherwise treat as ticker/name.
1. **Local index** (no API call at request time): from `/coins/list?include_platform=true`, refreshed daily. Gives the CoinGecko-listed coins on Solana whose symbol or name matches, with mints.
2. `GET /onchain/search/pools?query={ticker}&network=solana&include=base_token,quote_token,dex` (page 1, optionally page 2). Collect unique tokens whose `symbol` equals the ticker case-insensitively (or whose name matches), from both base and quote sides.
3. Union the mints from 1 and 2, then one call: `GET /onchain/networks/solana/tokens/multi/{mints}?include=top_pools` (50 per call on Analyst, 30 on Demo). Gives per candidate: `coingecko_coin_id`, `price_usd`, `fdv_usd`, `market_cap_usd`, `total_reserve_in_usd`, `volume_usd.h24`, `launchpad_details`, and the top pool's `pool_created_at` and `transactions`.
4. Optional, listed candidates only: `GET /coins/markets?vs_currency=usd&ids={ids}` for `market_cap_rank` and exchange-wide `total_volume`.
5. For the top 3 to 5 only: token info (2.4) for GT Score, holders, authorities.

Cost: 2 calls for a ranked list, plus 1 per candidate you enrich. If the well-known coin with that ticker is not on Solana at all (true for the rank-51 `pepe`, an Ethereum token), say so; `/search` or `/coins/markets?symbols=` reveals it.

Ranking inputs (our scoring, to be labelled as ours):

- Listed on CoinGecko (`coingecko_coin_id`), then `market_cap_rank`
- `total_reserve_in_usd` and `volume_usd.h24` on a log scale
- `holders.count`
- Age (oldest pool / launchpad completion)
- Demote: `mint_authority` or `freeze_authority` = `"yes"`, top-10 share very high, holder count tiny, liquidity under your floor, volume far above liquidity with few traders

Live snapshot for "PEPE" on Solana, 4 Dec 2026, to sanity-check a ranker:

| Mint | Listed | Token reserve | 24h vol | Holders | Mint auth | Note |
|---|---|---|---|---|---|---|
| `B5WTLaRw...2R6B` | `pepe-sol` (rank 3544) | $130K | $134K | n/c | n/c | pool since May 2024 |
| `PEPEqnuu...X55m` | no | $374K | $321K | 28,832 | **yes** | top 10 = 42%, GT 54 |
| `FapHHLT2...y8ir` | no | **$84** | $219K | **43** | null | top 10 = 99.9997% |
| `9D45aLoV...pump` (QEPE, near-match) | no | $40K | $3.4M | 11,431 | no | graduated from pump.fun yesterday |

(n/c = not checked.) Page 1 of the search also showed five more non-listed "PEPE" mints whose pools look like `FapHH...`'s ($2M to $4M pool reserve, 6 to 15 trades in 24h). I did not pull token info for those five.

### Budget

Demo: 10k credits/month and 100/min is roughly 2,000 to 3,000 explains a month with no caching. Fine for building, tight for a public demo. Analyst: 500k/month. Cache aggressively either way, and keep the top-holders, token-OHLCV and wallet calls behind a plan flag so the bot degrades cleanly on Demo.

---

## 4. Attribution

Source: `https://brand.coingecko.com/resources/attribution-guide`. The hackathon requires attribution "wherever it's shown"; the Builder Kit phrases it as: show **"Data by Coingecko API"** wherever the data appears.

Accepted **text** attributions for price/market data (link the name):

- "Data provided by [Coingecko](https://www.coingecko.com)"
- "Price data by [Coingecko](https://www.coingecko.com)"
- "Source: [Coingecko](https://www.coingecko.com)"
- "Powered by [Coingecko API](https://www.coingecko.com/en/api/)"

For **on-chain data** (everything under `/onchain`):

- "On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com)"
- "Powered by [GeckoTerminal](https://www.geckoterminal.com)"
- "Source: [GeckoTerminal](https://www.geckoterminal.com)"
- "Powered by [Coingecko API](https://www.coingecko.com/en/api/)"

"Powered by Coingecko API" is valid for both kinds, so one line covers us.

**Logo** attribution (alternative to text): use the official SVG/PNG from the Brand Kit (`https://brand.coingecko.com/resources/brand-kit`), not the sample images on the guide page; hyperlink the logo to `https://www.coingecko.com` or `https://www.coingecko.com/en/api` (GeckoTerminal logo → `https://www.geckoterminal.com` or the API page); add the words "Data powered by" or "Price data provided by" (on-chain: "On-chain data powered by" / "On-chain data provided by") next to it.

Do: place it visibly, close to the data (above or below). Optional UTM: `?utm_source=[projectname]&utm_medium=referral`. Do not: alter logos, obscure the attribution, attribute non-CoinGecko data to them (e.g. Jupiter quotes), or imply partnership ("We partner with Coingecko", "Endorsed by Coingecko", "official data partner"). Keep it minimal, not repeated excessively.

Practical application (my reading, the guide does not cover bots or voice **[unverified]**): a linked footer line on every Telegram message that shows data; a line in the README; for Alexa, say "Data provided by CoinGecko" once per response and put the linked text in the companion card.

Kit rule to copy: "Any scores, labels or trading decisions you compute are yours, not Coingecko fields. Say so in the UI." So the green/yellow/red verdict needs a line such as "Risk rating is our own, based on Coingecko API data. Not financial advice."

---

## 5. AI tooling for coding agents

| Tool | What it is | Install (Claude Code) |
|---|---|---|
| **Agent Skill** | Installable skill package (`github.com/coingecko/skills`) that gives the agent knowledge of endpoints, params and workflows | `npx skills add coingecko/skills -g -y` |
| **CoinGecko MCP** | Live data server. Exposes two tools: `search_docs` (SDK docs lookup) and `execute` (runs TypeScript against the official SDK in a sandbox) | With key: `claude mcp add --transport http coingecko https://mcp.pro-api.coingecko.com/mcp` then run `/mcp` in a session to authenticate in the browser. Keyless: `https://mcp.api.coingecko.com/mcp` |
| **Docs MCP** | Searches the documentation only, no market data | `claude mcp add --transport http coingecko-docs https://docs.coingecko.com/mcp` |

- Local MCP alternative (key via env, no browser auth): `claude mcp add coingecko -e COINGECKO_PRO_API_KEY=KEY -e COINGECKO_ENVIRONMENT=pro -- npx -y @coingecko/coingecko-mcp` (Demo: `COINGECKO_DEMO_API_KEY` + `COINGECKO_ENVIRONMENT=demo`).
- Cursor/Codex use `npx mcp-remote <url>`; per-tool guides at `docs.coingecko.com/ai-integration`.
- MCP calls count toward the key's rate limit and credits. Both remote servers also serve `/sse`; prefer `/mcp`.
- Also available: `cg` CLI (`npm install -g @coingecko/cg`), and docs as plain text (`https://docs.coingecko.com/llms.txt`, any page + `.md`).
- Solana side, from the kit: `npx skills add https://github.com/solana-foundation/solana-dev-skill` and `claude mcp add --transport http solana-mcp https://mcp.solana.com/mcp`.

These are development aids. The bot itself should call REST (or the SDK) directly.

---

## 6. Builder Kit: what is useful for us

Site: `https://faint-thicket-5vqq.here.now/`. Source: `https://github.com/cg-growth/content/tree/main/hackathon-kits/long-tail-builder-kit`. Agent-oriented summary: `site/KIT.md` in that repo.

- **Consumer recipe = "Wallet interface"** (`site/recipes/consumer-wallet/`). `wallet.js` is a DOM-free data pipeline: wallet balances → tokens/multi (logos, top pool) → wallet PnL → token info for a safety badge. Its `safetyView()` is the closest thing to our verdict: colour from GT Score (70+ green, 40 to 69 amber, under 40 red), flags for `mint_authority == "yes"`, `freeze_authority == "yes"`, top 10 > 50%, honeypot `"yes"`; tokens under $10K liquidity are excluded from totals. The README states these thresholds are the recipe's own choices.
- **Trading recipe `score.js` / `config.json`** has a fuller, tunable risk model worth reading: safety weights (GT Score 35 / authorities 25 / top-10 ex-LP 25 / holder count 15), hard gates (mint or freeze active, top 10 > 60% ex-LP, dev holding > 20%), liquidity scored on a log scale, high volume-to-liquidity marked down as possible wash trading, and separate rules for tokenized stocks (active authorities are normal there).
  - The volume-to-liquidity rule, read from `score.js` (`liquidityScore`, repo HEAD `9576a25` on 4 Dec 2026): `turnover = pool volume_usd.h24 / pool reserve_in_usd`. Under 0.2x is marked down as too quiet, 0.2x to 5x gets full marks, and above 5x the score falls in a straight line until 20x, where it stops at 40 out of 100. The reason line reads "24h volume is N x liquidity (high, may include wash trading)" above 5x. It is one pool's two-sided reserve, not the token-side number we use. It has no rule about how many wallets did the trading; the megafilter screen only asks for `tx_count_min: 500`.
  - For tokenized stocks the kit relaxes concentration by rule ("often custody or protocol wallets", gate at 95% instead of 60%), keyed on the token being in the xStocks issuer list. It does not identify wallets either.
- **Key-hiding pattern:** browser → `/api/cg/*` → server adds the key (`dev/server.mjs`, `.herenow/proxy.json` allowlist). Same idea applies to our bot backend: the key lives only server-side in `.env`.
- **Each recipe has `xray.json`** mapping UI elements to endpoints, and recorded sample responses under `data/` (e.g. `consumer-wallet/data/sample.json`) that work as fixtures for tests without spending credits.
- Kit notes confirmed above: megafilter `no_honeypot` is not supported on Solana; top traders only cover tokens created after 1 Sep 2023; webhooks are not part of hackathon access.

Hackathon rules that shape the build (from the listing):

- The listing's own idea #1 is ours almost word for word: "Pre-swap token check. Paste a Solana token address into a Blink, extension or Telegram bot and get liquidity, pool age, mint and freeze authority, holder concentration and recent sell pressure, in plain language, before you buy. Data: Token Info (security), top holders, the token's top pools, recent trades." Expect several similar entries; ticker disambiguation, the voice interface and the Jupiter buy/sell flow are the differentiators.
- Judging: usefulness, CoinGecko data at work, execution (a judge can run it from the README), Solana integration, design and demo. Track lens: "could someone new to crypto use it without help?"
- Submit by **15 Dec 23:59 UTC**: public GitHub repo, demo video up to 3 minutes, README with setup steps, `.env.example`, "How Coingecko API is used" and "How Solana is used" sections, 2 to 4 screenshots or GIFs, attribution wherever data is shown.
- Disqualifiers: leaked API keys, fabricated results, a reskinned kit recipe.

---

## 7. Checked with the hackathon Pro key (4 Dec 2026)

Everything here was called live on `pro-api.coingecko.com` with our own key. It answers two questions for the risk engine: can the API tell us who the big holders are, and what does fake-looking volume look like in the data.

### 7.1 Who are the big holders? What the API says

**`top_holders` labels [live].** 46 tokens, 1,553 holder rows (majors, trending tokens, new pools, look-alikes):

| `label` | Rows | What it tells us |
|---|---|---|
| `null` | 1,456 | nothing |
| `"LP"` | 71 | a liquidity-pool account (we already leave these out) |
| `"Wallet 3"` | 11 | nothing. Always the same address (`9WzD…AWWM`), which holds 10.9% of WIF, 9.5% of BONK and 41% of ACT. The label does not name an owner |
| `"1"`, `"2"`, `"Wallet 1"`, `"Wallet 2"` | 14 | nothing |
| `"Pool Authority"` | 1 | one row on wrapped SOL (0.6%). Left counted |

No row is labelled team, treasury, locked, vesting or exchange. `include_pnl_details=true` adds PnL columns (all null for JUP's two biggest wallets) and an `explorer_url`, and no owner field.

**Token info and token data [live].** The same attribute set on all 46 tokens (section 2.4): no lock, vesting, treasury or allocation field. `developer_holding_percentage` is `"0.0"` for JUP. `launchpad_details` is null for JUP, BONK, WIF, PYTH and JTO.

**Pool detail [live].** `locked_liquidity_percentage` is about a pool's own liquidity being locked, not about holders: null for JUP/SOL and BONK's top pool, `"100.0"` for a pump.fun AMM pool, `"0.0"` for the fake PEPE pool. Not used yet.

**`GET /coins/{id}` [live].** `market_data.circulating_supply` and `total_supply` give a total with no wallets attached (JUP: 3.32 billion of 6.86 billion, so 51.6% is not in circulation). `has_supply_breakdown` (boolean) says whether the next endpoint has data. `categories` describe the project's sector, not its holders.

**`GET /coins/{id}/supply_breakdown` [live], Analyst plan and up.** This is the only place where the API names wallets:

```json
{"id":"orca","symbol":"orca","name":"Orca",
 "supply_data":{"total_supply":74999495.63821,"circulating_supply":60798727.301071,"outstanding_supply":null,"non_circulating_supply":14200768.337139,"last_updated":"2026-12-04T17:53:50.000Z"},
 "non_circulating_wallets":[{"address":"GwH3Hiv5mACLX3ufTw1pFsrhSPon5tdw252DBs4Rx4PV","label":"Orca Community Treasury Wallet ","balance":14200768.337139,"percentage_of_total_supply":18.934485113929398,"anomaly":false,"last_updated":"2026-12-04T17:00:00.000Z"}]}
```

- The `address` values are the same addresses `top_holders` returns, so the two lists can be joined exactly. Checked on TRUMP, DRIFT, ORCA, ME, PUMP and TNSR.
- `label` is CoinGecko's own text and can be null: "Foundation wallet", "Team", "Community campaigns" (DRIFT); "Token custodian", "Vesting Vault" (PUMP); "Ecosystem", "Strategic Participants", "Contributors" (ME); "Community", "Investors", "Reserve", "Team/Advisors" (TNSR); null (TRUMP's one wallet with 70.6%).
- `anomaly: true` means CoinGecko considers the balance unreliable (seen on one ME wallet: 7.3% here, 0.4% in `top_holders`). We do not use those rows.
- Percentages can differ from `top_holders` (TNSR: 15.7% here, 20.0% there), so we take shares from `top_holders` and only the wallet's identity from here.
- A coin without a breakdown answers 200 with `"non_circulating_wallets": []` and null supply numbers.

Coverage, 40 Solana-listed coins checked:

| Has a breakdown (7) | No breakdown: empty list (33) |
|---|---|
| TRUMP, PUMP, ORCA, DRIFT, ME, TNSR, ANSEM (the-black-bull) | **JUP, BONK, WIF, PYTH, JTO**, RAY, PENGU, W, KMNO, RENDER, HNT, POPCAT, FARTCOIN, MEW, GRASS, MOODENG, LAYER, ZEUS, IO, JLP, JitoSOL, USDC, pepe-sol, wrapped SOL, cbBTC, WETH (Wormhole), bridged ZEC, ACT, STONK, QI, Pois, FIONA, BB84 |

**What that allows.** Where the breakdown names a wallet, we leave it out of the top-10 share and show it separately with CoinGecko's label. For JUP, BONK, WIF, PYTH and JTO the API gives nothing that identifies a holder, so the engine does not relax anything on the claim that those wallets are locked. It changes the wording to say that we cannot tell whose they are (reasoning in `src/risk/thresholds.ts`, `established`).

### 7.2 Fake-looking volume: what the data shows

**`transactions.h24.unique_traders` [live]** is on every pool object (token pools, `include=top_pools`, pool search) on the Pro host and in the GeckoTerminal public API. It is null on pools with 0 buys and 0 sells.

**Volume against token-side liquidity** (`volume_usd.h24 / total_reserve_in_usd` of the token):

| Group | Tokens (ratio) |
|---|---|
| Solana majors | BONK 0.5, WIF 0.2, JUP 2.2, PYTH 0.8, JTO 0.5, RAY 0.7, TRUMP 1.1, PUMP 1.5, JitoSOL 1.5, wrapped SOL 0.2, USDC 3.1, TSLAx 3.4 |
| Bridged majors in concentrated pools | cbBTC 14.3, WETH 12.3, WBTC 10.9, ZEC 10.4, HYPE 10.3 |
| Trending, weeks old or older | QI 39, Pois 39, Warren 9.6, FIONA 4.3 |
| Trending, about a day old | SQI 82, QEPE 85, Jesus 98, OPCAT 126, Jordglob 412 |
| Look-alike tokens found by pool search | fake PEPE 1,972, fake DOGE 1,966, TOAD 1,856, "SOL-USDT" 3,237 |

The kit's 5x line would flag cbBTC and WETH, so our caution line is 20x and the warning line 50x.

**Wallets behind the volume.** 387 pools from ten pool searches (`pepe`, `trump`, `usdc`, `bonk`, `wif`, `doge`, `elon`, `sol`, `ai`, `cat`), 180 of them with $10K or more of 24h volume:

- 50 pools had 2 to 10 wallets and $155K to $673K of volume ($42K to $164K per wallet), nearly all named like majors ("SOL-USDT / USDC", "DOGE / USDC", "PEPE / USDC"), most with 11 to 28 trades. One more had 8 wallets making 800 trades for $43K ($5.4K per wallet).
- All 127 pools with more than 30 wallets stayed under $22.1K per wallet (the highest was cbBTC/USDC: $33.1M from 1,501 wallets). The two pools in between had 11 and 15 wallets at $4.7K and $1.2K per wallet.
- Trades per wallet does not separate the groups: RAY 16.5, PYTH 14.3 and JitoSOL 13.7 are as high as the suspicious pools, because of arbitrage bots. Not used.

### 7.3 Seen along the way, not changed

- PUMP (rank 69) returns `launchpad_details: {"completed": false, "graduation_percentage": null, "completed_at": null}`, so the engine says it is "still in its launch phase". That is the API's answer for a token that never had a bonding curve; the launch-phase check should probably require a graduation percentage.
- On the Pro plan the fake PEPE's top-10 share is 6.9%, because the wallet holding 93% is labelled `LP`. The token is red for other reasons, but the "ownership is spread out" line is misleading there.
- Bridged tokens (cbBTC, WETH, ZEC) have `market_cap_rank: null`, so rank-based rules never apply to them.

---

## Open items to confirm once we have a key

1. Demo key really serves `/onchain/search/pools`, token info and token pools (docs say yes; keyless returned 401).
2. `/onchain/search/pools` on the Pro host returns the same shape as the GeckoTerminal public API response used here.
3. `GET /key` output for the hackathon key (plan name, 500/min, 500k credits).
4. Per-endpoint cache/update frequency (blank in the docs today).
5. Whether `include_composition=true` on the token endpoint returns per-pool token-side liquidity (verified on the pool endpoint only).
