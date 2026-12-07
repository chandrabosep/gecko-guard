# How Solana is used

Everything the app does is on Solana mainnet.

**Reading.** Every lookup is on the `solana` network and a token is identified by its mint address. The checks are the ones that matter for SPL tokens: mint authority, freeze authority, holder concentration, pool liquidity and age.

**Wallets.** A wallet is connected by signing a message with it (`signMessage`, Ed25519). The server verifies the signature with Node's built-in crypto and stores the public address. No transaction, no fee, no key on the server. Balances come from Coingecko's wallet endpoint, or from a Solana RPC node with `getBalance` and `getTokenAccountsByOwner` for both the Token and the Token-2022 program. Sale amounts ("half", "all") are integer arithmetic on the raw balance read from the RPC node.

**Swaps.** Jupiter Swap API V2 (`https://api.jup.ag/swap/v2`):

- `GET /order` with the user's wallet as `taker` returns a quote and an unsigned version-0 transaction for that wallet. It is asked once for the trade card and again, fresh, when the user taps approve, because the transaction's blockhash is only valid for about a minute.
- The user's wallet signs it (`signTransaction`). The server reads the signed transaction with a small parser of its own (`src/solana/tx.ts`): it checks that the wallet is a required signer, that its signature over the message is valid, and whether the wallet changed the message.
- `POST /execute` lands it. If Jupiter does not accept the transaction (a wallet may add its own guard instructions before signing, which Jupiter rejects), the same signed bytes are sent with `sendTransaction` through the app's RPC node and followed with `getSignatureStatuses` until confirmed, failed or expired. A signed transaction can be processed at most once, so this cannot trade twice.

**Wallet apps.** Telegram buttons only take https links, so the approve button is the wallet's `browse` link (`https://phantom.com/ul/browse/<url>?ref=<origin>`, `https://solflare.com/ul/v1/browse/<url>?ref=<origin>`). It opens our sign page inside the wallet app's browser, where the page reaches the wallet through its injected provider (`window.phantom.solana`, `window.solflare`) or the Wallet Standard. The page loads `@solana/web3.js` 1.99.0 from our own origin for one job: turning Jupiter's bytes into the `VersionedTransaction` a wallet signs.

**What the server never does.** It builds no transaction, holds no key and signs nothing. It cannot move funds, with or without the user.

Not built: a Squads multisig vault with spending limits (researched in [research/solana.md](research/solana.md)).
