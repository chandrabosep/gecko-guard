# Wallets, portfolio and trading

Gecko Guard can connect a Solana wallet, show what it holds, and prepare a buy or a sale. It cannot make a trade happen. Only the wallet's owner can, by approving it in their own wallet app.

This page explains how that works, how to set it up, and how to test it on a phone with a very small real trade.

Swaps run on Solana **mainnet** through Jupiter. There is no test network for Jupiter, so every trade uses real money. Start small.

## The rule

**The server never holds a key that can move anyone's funds.** It holds no Solana key at all.

- About a wallet it stores one thing: the public address (`DATA_DIR/wallets.json`).
- Jupiter builds each swap transaction for the user's wallet. The wallet app shows it and signs it. The server only carries the bytes between the two.
- Alexa and the question-answering agent can ask for a trade card to be put in the chat. Neither can approve one.

## The flow

```mermaid
sequenceDiagram
    autonumber
    actor U as User (phone)
    participant T as Telegram bot
    participant S as Gecko Guard server
    participant CG as CoinGecko API
    participant J as Jupiter Swap API
    participant W as Wallet app (Phantom / Solflare)
    participant C as Solana mainnet

    U->>T: buy 500 rupees of BONK
    T->>S: order (read by code, not by a model)
    S->>CG: resolve BONK, token facts
    S->>S: risk engine: green / yellow / red
    S->>CG: simple/price (SOL in INR and USD)
    S->>S: 500 INR -> SOL, check the dollar limit
    S->>J: GET /order (quote for the user's wallet)
    S->>S: check price impact, slippage, value
    S-->>T: trade card + one-time link
    T-->>U: card with [Approve in Phantom] [Approve in Solflare] [Cancel]
    Note over U,T: A red token shows a warning and<br/>"I understand the risk" first. No link until it is tapped.
    U->>W: taps Approve (https "browse" link)
    W->>S: GET /w/sign?t=token (our page, inside the wallet's browser)
    U->>W: taps Continue
    W->>S: POST /w/api/trade/order {token, wallet address}
    S->>J: GET /order again, now (fresh blockhash, about one minute to live)
    S-->>W: unsigned transaction + fresh numbers
    W->>U: wallet shows what leaves and what arrives
    U->>W: approves (or declines: nothing is sent)
    W->>S: POST /w/api/trade/submit {token, signed transaction}
    S->>S: verify the wallet's signature
    S->>J: POST /execute
    J->>C: lands the transaction
    J-->>S: result
    S-->>W: result + Solscan link
    S-->>T: result message in the chat
```

If Jupiter's `/execute` does not take the signed transaction, the server sends the same signed bytes through its own RPC node instead and waits for confirmation. See [Landing the trade](#landing-the-trade).

## What you can say

| In Telegram | What happens |
|---|---|
| `/wallet` or `connect my wallet` | Buttons that open the connect page inside Phantom or Solflare |
| `/wallet <address>` | Watch an address. Portfolio only. No trading, because nothing proves the wallet is yours |
| `/wallet disconnect` | The address is forgotten |
| `/portfolio` or `what's in my wallet` | Holdings with values, a total, and a quick risk rating on the biggest tokens |
| `buy 500 rupees of BONK`, `buy $10 of WIF`, `/buy 0.05 SOL of JUP` | A trade card. You pay with SOL unless you add `with USDC` |
| `sell half my WIF`, `sell all my PEPE`, `/sell $5 of BONK` | A trade card. You receive SOL unless you add `for USDC` |
| **Buy** under a verdict card | Asks how much ($1, $5, $10 or type your own), then makes the card |

Amounts can be in rupees, dollars, euros, pounds, SOL, USDC, a number of tokens, or a share of a holding (half, all, 25%).

| To Alexa | What happens |
|---|---|
| "…buy 500 rupees of BONK" / "…sell half my BONK" | Alexa reads the order back. On "yes" the trade card goes to your Telegram: "I've sent it to your phone for approval." |
| "…what's in my wallet" | The total and the three biggest holdings aloud. The full list goes to Telegram |
| "…connect my wallet" | The connect buttons go to Telegram |

The agent ("ask anything") has two wallet tools. `wallet_portfolio` reads the portfolio. `prepare_trade` puts a trade card in the chat, and the code only lets it run when your own message is an order that states the amount (for example "buy $5 of it" about a token you were just discussing). A named token with an amount never goes to the agent at all: it is read by code and becomes a card directly.

## Connecting a wallet

1. `/wallet` makes a one-time link to `PUBLIC_BASE_URL/w/connect?t=<token>` and puts it on two buttons:
   - Phantom: `https://phantom.com/ul/browse/<url>?ref=<origin>`
   - Solflare: `https://solflare.com/ul/v1/browse/<url>?ref=<origin>`

   These are ordinary https links, which is all a Telegram button accepts. They open our page inside the wallet app's own browser, where the wallet is available to the page.
2. The page asks the wallet to connect, which gives it the address.
3. The page asks the server for the message to sign. The server builds it; the page cannot change it:

   ```
   Gecko Guard: connect this wallet to Telegram

   I am linking this wallet to the Telegram chat of @you, so Gecko Guard can show my portfolio there and prepare trades for me to approve.

   This is not a transaction. It costs nothing and cannot move funds.

   Site: your-tunnel.example
   Wallet: <address>
   Code: <random>
   Valid until: <time>
   ```
4. The wallet signs it (`signMessage`). No fee, nothing on chain.
5. The server rebuilds the same message, checks the Ed25519 signature against the address (Node's built-in crypto), and stores `chat -> address` as verified. The bot posts "Wallet connected" in the chat.

A link works once, lasts 10 minutes, and stops working after five wrong signatures. Asking for a new link cancels the old one.

## Portfolio

First choice is CoinGecko's own wallet endpoint, which is on the Analyst plan:

`GET /onchain/wallets/{address}/balances?networks=solana` returns the 50 largest holdings already priced, the total value, and how many tokens the wallet holds in all.

On the Demo plan, or if that call fails, balances are read from the Solana RPC node (`getBalance` and `getTokenAccountsByOwner` for both the Token and Token-2022 programs) and priced with CoinGecko's `tokens/multi` and `simple/price`. The message says when this fallback was used.

Either way every price is CoinGecko's. A token with no price is listed as "no price" and left out of the total.

The six most valuable tokens (never SOL itself, and none worth under $1) get a 🟢 🟡 🔴 badge from the same risk engine as a token check. Badges are kept for 10 minutes. If a lookup fails or takes too long, that row simply has no badge.

## The trade card

Before a card is shown, in this order:

1. **Wallet.** A verified wallet must be connected. A watch-only address cannot trade.
2. **Token.** The usual resolver picks the token and the card shows its contract address. For a sale it picks, among the tokens sharing that name, the one your wallet actually holds.
3. **Risk.** The risk engine runs on every buy. If the token cannot be checked, no buy is prepared.
4. **Amount.** What you said becomes an exact input amount:
   - Rupees, dollars, euros, pounds: divided by CoinGecko's `simple/price` for SOL (or USDC) in that currency. The card states the rate: `₹500 at 1 SOL = ₹5,246.32 (CoinGecko rate)`.
   - A number of tokens to buy: priced with CoinGecko's token price. Jupiter swaps an exact amount *paid*, so the amount received is marked as an estimate.
   - Half, all, 25%: integer arithmetic on the raw on-chain balance, read from the RPC node at that moment. "All" is every last unit.
   - Selling SOL keeps 0.01 SOL back for fees.
5. **Limit.** The dollar value (CoinGecko prices) must not be above `MAX_TRADE_USD`.
6. **Quote.** A live Jupiter `/order` for your wallet. It is refused if:
   - the price impact is above `MAX_PRICE_IMPACT_PCT`, or Jupiter gives no impact figure
   - Jupiter's own valuation is more than 5% above `MAX_TRADE_USD` (a second check with different prices)
   - Jupiter says the wallet cannot pay (not enough of the input, or not enough SOL for fees)
   - there is no route

   If Jupiter picks a slippage above `MAX_SLIPPAGE_BPS`, the order is asked for again with the limit as the slippage.

The card shows: what you pay, the estimated amount you receive, the least you can receive, the value, the price impact, Jupiter's fee, the network fee, the risk verdict with its main reasons, the contract address and the wallet. Every number is from Jupiter or CoinGecko. Nothing is estimated by the app.

**High-risk tokens.** For a buy of a token rated 🔴 the card has no approve button. It shows the warning and one button: **I understand the risk**. Tapping it puts the approve buttons on the card. The server enforces this too: until that tap, the approval link is given no transaction.

A refusal is always a plain sentence that ends by saying nothing was prepared.

## The sign page

`PUBLIC_BASE_URL/w/sign?t=<token>`, opened inside the wallet app by the approve button.

1. It shows the same summary as the card, built from the same code.
2. **Continue** connects the wallet and asks the server for a fresh order. The server only answers the wallet the card was made for, and builds the order from what it stored. Nothing the page sends can change the token, the amount or the wallet.
3. The fresh order goes through every check in step 6 above again. If it would now pay out more than 2% less than the card showed, the page says so and asks before going on.
4. The wallet shows what will leave and what will arrive. You approve or decline there. Declining sends nothing.
5. The signed transaction goes back to the server, which checks that it carries a valid signature of the card's wallet, then lands it.
6. The page shows the result with a Solscan link. The bot posts the same result in the chat.

A swap transaction is only valid for about a minute. That is why it is built when you tap **Continue**, not when the card is made. If you take longer than that in the wallet, the server sees that the transaction has expired, sends nothing, and the page offers a fresh quote.

If the page is opened in an ordinary browser, it shows **Open in Phantom** and **Open in Solflare** buttons instead. On a computer with a wallet extension it works directly.

## Landing the trade

1. The server calls Jupiter `POST /execute` with the signed transaction and the order's `requestId`. Jupiter sends it, retries and confirms.
2. `Success`: done. The amounts in the result message are the ones Jupiter reports as actually moved.
3. A positive result code means the swap reached the chain and the program rejected it (6001 is "price moved past the slippage limit"). That is final. Nothing was swapped.
4. Codes -1004 and -1005 (expired) and the -2000 family (market-maker quotes) are final too.
5. Anything else (Jupiter does not accept the transaction, has lost the quote, or cannot be reached) starts the **fallback**: the same signed bytes go to our RPC node with `sendTransaction`, and the server polls until the transaction is confirmed, fails, or can no longer land.

Why a fallback is needed: a wallet may change a transaction before signing it. Phantom documents that it may add "Lighthouse" guard instructions. Jupiter's `/execute` only accepts the exact transaction it built and answers code -3 for a changed one. The changed transaction is still valid and signed by the user, so it can be sent directly.

Why the fallback is safe: a signed transaction has one signature and can be processed at most once. Sending it again cannot trade twice.

When the fallback is not possible: some orders are filled by a market maker, who has to sign too. Only Jupiter can add that signature, so such a transaction is not sent through RPC and the trade is reported as not completed.

If the server stops waiting before it sees the transaction confirm, the result says "sent, not confirmed yet" and tells you to check the explorer link before trying again.

## One-time links

| | Connect link | Approval link |
|---|---|---|
| Token | 256 random bits in the URL | 256 random bits in the URL |
| Lifetime | 10 minutes | 10 minutes |
| Tied to | the chat that asked | the chat and the wallet the card was made for |
| Used up by | one valid signature | one signed transaction accepted for sending |
| Kept | in memory | in memory |

A restart cancels every open link. The Telegram buttons **Cancel** and **I understand the risk** carry a short id that only works in the chat the card belongs to.

## The pages

- Static files in `web/`, served by the same Express app under `/w`. No build step.
- Headers on every response: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer` (the token is in the URL), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- No cookies, no storage, no analytics, no third-party requests.
- Text from the server is always inserted as text, never as HTML.
- The wallet is found through the provider the wallet app injects (`window.phantom.solana`, `window.solflare`) or through the Wallet Standard events for any other wallet.

**Vendored library.** `web/vendor/solana-web3-1.99.0.iife.min.js` is `lib/index.iife.min.js` from the npm package `@solana/web3.js@1.99.0` (MIT), with its last line (the source-map comment) removed. The sign page uses it for one thing: turning Jupiter's transaction bytes into the `VersionedTransaction` object that a wallet's `signTransaction` expects. It is served from our own origin so the policy can stay at `script-src 'self'`. To verify it:

```bash
npm pack @solana/web3.js@1.99.0
tar -xzf solana-web3.js-1.99.0.tgz package/lib/index.iife.min.js
shasum -a 256 package/lib/index.iife.min.js
# ecfdbe556175b8e7598c7b4189c5abd5b37858671bbb115799fa2b7c0b3715f4
```

The server does not use this library. It reads transactions with the small parser in `src/solana/tx.ts`.

## Setup

| Variable | Purpose | Default |
|---|---|---|
| `PUBLIC_BASE_URL` | Public https address of this server. The approve and connect buttons open `<this>/w/...` | none: wallets cannot be connected, trades cannot be approved |
| `SOLANA_RPC_URL` | JSON-RPC endpoint for balances and the fallback sender. A free [Helius](https://www.helius.dev/) key is enough: `https://mainnet.helius-rpc.com/?api-key=...` | the public endpoint, which is rate-limited |
| `JUPITER_API_KEY` | Optional key from [developers.jup.ag/portal](https://developers.jup.ag/portal) | none: one quote every two seconds |
| `MAX_TRADE_USD` | Largest single trade in US dollars | `50` |
| `MAX_SLIPPAGE_BPS` | Largest slippage in basis points (100 = 1%) | `300` |
| `MAX_PRICE_IMPACT_PCT` | Largest price impact in percent | `3` |
| `WALLET_PAGES_CSP` | The Content-Security-Policy on the wallet pages. Leave on | `true` |

A wrong value in any of the three limits stops the app at start. It never falls back to a default silently.

`PUBLIC_BASE_URL` has to be an https address that a phone can reach:

```bash
ngrok http 3000                                   # or the PORT you use
# or
cloudflared tunnel --url http://localhost:3000
```

Copy the https address into `.env` and restart the app. A free tunnel gets a new address each time it starts, so do this again whenever you restart the tunnel. `pnpm dev` does not pick up `.env` changes by itself: stop it and start it again.

At start the log line `Gecko Guard starting` shows `walletPages` (your address + `/w`) and the three limits.

## Check it without a phone

```bash
pnpm trade:dry-check                              # buy 500 rupees of BONK
pnpm trade:dry-check "sell half my BONK" <wallet address>
```

This runs the real code against the real CoinGecko API, Jupiter and RPC node: the token check, the conversion, the limits, a live quote, and the fresh order with its transaction. It uses a public address it has no key for, so it cannot sign, and it never calls `/execute`. It prints the trade card's rows and stops where your wallet app would take over.

## Test on a phone with a tiny real trade

You need: the Phantom (or Solflare) app on the phone with about 0.02 SOL in it, and Telegram on the same phone.

1. Start a tunnel to the app's port, for example `ngrok http 3100`. Copy the `https://...` address.
2. In `.env` set:

   ```
   PUBLIC_BASE_URL=https://<the address from step 1>
   MAX_TRADE_USD=2
   ```

   Optional but better: `SOLANA_RPC_URL` with a free Helius key.
3. Restart the app (`pnpm dev`). Check the start-up log shows `"walletPages":"https://<your address>/w"` and `"maxTradeUsd":2`.
4. Optional: run `pnpm trade:dry-check "buy $1 of BONK"` on the computer. If that prints a trade card, CoinGecko, Jupiter and the RPC node all work.
5. On the phone, in Telegram, send the bot `/wallet`. Tap **Open in Phantom**.
   - A free ngrok address first shows ngrok's own warning page. Tap **Visit Site**. (cloudflared has no such page.)
   - Phantom may warn that the site is new or unreviewed. That is expected for a fresh tunnel address.
6. On the page tap **Connect Phantom**, approve the connection, then approve the message. The page says "Wallet connected", and so does the bot in Telegram.
7. Back in Telegram send `/portfolio`. You should see your SOL and tokens with values.
8. Send `buy $1 of BONK`. Read the card: what you pay, what you receive, the fees, the verdict, the contract address.
9. Tap **Approve in Phantom**, then **Continue to Phantom** on the page. Phantom shows the swap. Approve it.
10. The page shows the result with a Solscan link, and the bot posts the same in Telegram. Open the link and check the amounts.
11. Sell it back: `sell all my BONK`, approve the same way.

Things worth trying while you are there:

- `buy $100 of BONK`: refused, above the limit.
- Tap **Cancel** on a card, then tap the approve button of that card: the page says the trade was cancelled.
- Decline in Phantom: the page says nothing was sent, and offers a fresh quote.
- Open an approve link, wait two minutes in Phantom's approval sheet, then approve: nothing is sent, and the page offers a fresh quote.
- A token the bot rates 🔴: the card has **I understand the risk** and no approve button.
- With Alexa linked: "Alexa, ask Gecko Guard to buy 100 rupees of BONK", then "yes". The card arrives in Telegram.

What a first buy of a token costs besides the trade: Jupiter's fee (0.1% on most pairs, already inside the quote), a network fee of a fraction of a cent, and a one-off deposit of about 0.0015 SOL for the new token account, which Solana returns when the account is closed.

## What has been tested, and what has not

Tested here:

- Unit and integration tests with Jupiter, the RPC node and CoinGecko replaced by stand-ins (`pnpm test`): conversions, amounts and decimals, limits and refusals, the high-risk gate, the one-time links, signature checks for connect and for transactions, the `/execute` fallback, the Telegram cards and buttons, the Alexa path, the agent tools, and the pages' API over real HTTP.
- Live, without signing (`pnpm trade:dry-check`): CoinGecko prices and wallet balances with the real key, real Jupiter quotes and transactions for a public address, balances from the public RPC node.
- The pages in headless Chrome with a stand-in wallet injected the way a wallet app injects its provider: connect, sign, decline, a used link, a high-risk card, a Wallet Standard wallet, all under the Content-Security-Policy.

**Not tested: anything on a real device with a real wallet.** In particular:

- Whether the `browse` link opens the page inside Phantom and Solflare from a Telegram button, on iOS and on Android.
- Whether the wallets' in-app browsers inject their provider on a page with this Content-Security-Policy. If the page says "has to be opened inside your wallet app" while you *are* inside the wallet app, set `WALLET_PAGES_CSP=false`, restart, and try again. If that fixes it, the policy is the cause.
- Whether Phantom changes the transaction on `signTransaction`, and whether Jupiter's `/execute` then accepts it. The fallback is built for the case that it does not, but it has only run against stand-ins.
- A real `/execute` call. It needs a funded, signing wallet.
- Solflare's provider in its in-app browser.

Do the phone test above before relying on any of this.

## If something goes wrong

| What you see | Likely cause | What to do |
|---|---|---|
| The bot says wallets can't be connected | `PUBLIC_BASE_URL` is empty | Set it and restart |
| The approve button opens a page that does not load | The tunnel address changed, or the tunnel is down | Update `PUBLIC_BASE_URL`, restart, ask for the trade again |
| "This link has expired or was already used" | Over 10 minutes old, already used, or the app restarted | Ask for the trade again |
| "This trade was prepared for wallet AbCd…wxyz" | Another account is active in the wallet app | Switch account, or connect this one with `/wallet` |
| "has to be opened inside your wallet app" inside the wallet app | The wallet did not inject its provider | Try `WALLET_PAGES_CSP=false` (see above) |
| "Your wallet doesn't have enough SOL…" | Not enough for the trade plus fees | Keep about 0.01 SOL spare |
| "I couldn't get a live quote just now" | Jupiter rate limit or outage | Wait a few seconds. A `JUPITER_API_KEY` raises the limit |
| "I couldn't read your wallet's balance" | The public RPC endpoint refused the call | Set `SOLANA_RPC_URL` |
| Result says "sent, not confirmed yet" | The network was slow | Open the Solscan link before trying again |

## Where the code is

```
src/solana/    base58, Ed25519 verification, the transaction reader, the RPC client, the Jupiter client
src/wallet/    wallet store, one-time tokens, connect (sign a message), deep links, portfolio
src/trade/     amounts, the trade service (prepare, order, submit), the words for cards and refusals
src/bot/desk.ts, walletMessages.ts   Telegram cards and buttons for all of the above
src/web/walletPages.ts               the pages' routes, headers and JSON API
web/           connect.html, sign.html, their scripts and stylesheet, the vendored library
scripts/trade-dry-check.ts           the live dry check
```
