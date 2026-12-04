# Solana research: swaps, approval flows, balances, architecture

Researched 4 Dec 2026 against live docs, npm, GitHub and mainnet. Deadline 15 Dec 2026.

How to read the confidence tags:

- **[LIVE]** I called the endpoint / ran the code today and saw the result.
- **[DOC]** Stated in the vendor's current documentation (URL in Sources), not exercised by me.
- **[SIM]** Built with the real SDK and passed `simulateTransaction` on mainnet (no signature, nothing sent).
- **[UNVERIFIED]** Reasoned or remembered, not confirmed. Test before relying on it.

Nothing in this document was tested on a physical phone. Every claim about what happens after a user taps a link in Telegram on iOS/Android is [UNVERIFIED] until you try it on a device. Do that on day 1.

---

## 0. Findings that change the plan

1. **Blinks infrastructure is gone.** `dialect.to` returns `DEPLOYMENT_PAUSED`; `docs.dialect.to`, `registry.dial.to`, `api.dial.to` have no DNS records; `www.blinks.xyz` (the Blinks Inspector that solana.com still links to) redirects to a GoDaddy for-sale lander; `dial.to` resolves but returned a Cloudflare 403 block page to my requests [LIVE]. The Actions *spec* is still published by Solana, but the interstitial, registry and inspector everyone used are not available. Do not build the approval flow on blink unfurling or dial.to.
2. **Phantom deprecated the `signAndSendTransaction` deeplink.** Deeplinks now offer `connect`, `disconnect`, `signTransaction`, `signAllTransactions`, `signMessage`; base URL moved to `https://phantom.com/ul/v1/...` [DOC]. Solflare still documents `signAndSendTransaction` [DOC].
3. **Phantom Portal is closed to new apps**, so you cannot get an `appId` for the Phantom Connect SDKs (`@phantom/browser-sdk`, `@phantom/react-sdk`) [DOC]. That removes the cleanest Telegram Mini App option.
4. **Jupiter "Ultra" is superseded by Swap API V2** at `https://api.jup.ag/swap/v2` (`/order` + `/execute`, or `/build`). Same request/response shape as Ultra. Works without an API key at 0.5 req/s [LIVE].
5. **`npm i @solana/web3.js` now installs v3.2.1**, a rewrite on top of `@solana/kit` with breaking changes. `@sqds/multisig@2.1.4` (latest) depends on `@solana/web3.js ^1.70.3`. Pin `@solana/web3.js@1.99.0` or you get two incompatible copies. See section 4.
6. **Telegram inline buttons only accept `HTTP` or `tg://` URLs** [DOC, Bot API 10.5]. `solana:`, `solana-action:` and `phantom://` cannot go in a button. `https://phantom.com/ul/...` universal links can.
7. **Rent is lower than older docs say.** Mainnet today: 0-byte account 0.00065024 SOL, 165-byte token account 0.00148844 SOL (old figure was 0.00203928) [LIVE]. Formula that fits: `(128 + bytes) * 5080` lamports.

---

## 1. Jupiter swap API (late 2026)

### 1.1 Endpoints

Base URL: `https://api.jup.ag/swap/v2` [DOC][LIVE]

| Path | Method | What it returns | Jupiter fee | Who lands the tx |
|---|---|---|---|---|
| `/order` | GET | Quote plus a ready, unsigned base64 transaction for `taker` | Yes (see 1.4) | Jupiter, via `/execute` |
| `/execute` | POST | Lands a signed `/order` tx, polls, returns parsed result | - | Jupiter |
| `/build` | GET | Raw instructions + lookup tables + blockhash; you assemble the tx | None | You (own RPC) |

- `/order` is the "Meta-Aggregator": Metis, JupiterZ (RFQ), Dflow and OKX compete. `/build` is Metis only [DOC].
- `/execute` only accepts transactions from `/order`; `/build` transactions "must be sent through your own RPC" [DOC, OpenAPI].
- `/order` transactions cannot be modified; `/build` gives full control [DOC].

Legacy status:

- Ultra (`ultra-api.jup.ag`, `api.jup.ag/ultra/v1/*`): "no longer actively maintained and has been superseded by Swap V2" [DOC]. Migration is a base URL change. `api.jup.ag/ultra/v1/order` still answered today [LIVE]. No sunset date published.
- Metis V1 (`/swap/v1/quote`, `POST /swap/v1/swap`, `/swap/v1/swap-instructions`): still answering on `api.jup.ag` without a key, and `POST /swap/v1/swap` still returns a complete unsigned v0 transaction that simulates cleanly [LIVE]. Docs say migrate to `/build`; I found no deprecation date.
- `lite-api.jup.ag`: "being phased out", rate limit dropping until retired; keyless `api.jup.ag` replaces it [DOC]. It still answered today [LIVE]. Do not use it.
- npm `@jup-ag/api@6.0.48` is a generated client for the older schema. Not needed; use `fetch`.

### 1.2 API key

- Not required. Keyless is 0.5 req/s on `api.jup.ag` [DOC]; all my calls today were keyless [LIVE].
- Free key from the Developer Platform (developers.jup.ag portal): 1 req/s. Paid: $25 = 10, $100 = 50, $500 = 150 req/s [DOC].
- Header: `x-api-key: jup_...`. The full key is shown only once at creation [DOC].
- `/execute` has a separate bucket (keyless 20/s, free 50/s) [DOC].
- Recommendation: get a free key on day 1. 0.5 req/s is tight when one user message triggers token search + order.

### 1.3 Getting an unsigned versioned transaction for a user pubkey

`GET /order?inputMint=&outputMint=&amount=&taker=` [LIVE]

- `amount` is in the input token's smallest unit. `swapMode` is `ExactIn` only [DOC]. So "buy 500 rupees of BONK" means "spend 500 rupees worth of SOL or USDC".
- Without `taker` you get a quote and `transaction: null` (good for the preview message) [DOC].
- With `taker`, `transaction` is a base64 v0 transaction. Decoded today: version 0, exactly one required signer (the taker), 1030 bytes [LIVE].
- If the taker cannot afford it, `transaction` is `""` and `errorCode`/`errorMessage` are set (1 = insufficient funds, 2 = insufficient SOL for gas, for aggregator routers) [DOC]. Handle this; it is the common failure for new users.
- `slippageBps` is automatic when omitted. I saw 120 and 300 bps chosen for SOL to BONK [LIVE].
- Leave `maxSupportedTransactionVersion` at its default (`0`). Version 1 transactions need a v1-capable client [DOC].
- Passing any optional parameter flips `mode` from `ultra` to `manual` and can restrict routing [DOC]. Observed: adding `excludeRouters` gave `mode: "manual"` [LIVE].
- Useful optional params: `slippageBps`, `receiver` (output goes to another wallet; disables Dflow/OKX), `payer` (someone else pays fees/rent), `excludeRouters` (`metis,jupiterz,dflow,okx`), `referralAccount` + `referralFee` [DOC].

Fields in the response I confirmed today: `transaction`, `requestId`, `router`, `mode`, `inAmount`, `outAmount`, `otherAmountThreshold`, `slippageBps`, `priceImpact`, `feeBps`, `feeMint`, `platformFee`, `inUsdValue`, `outUsdValue`, `lastValidBlockHeight`, `gasless`, `signatureFeeLamports`, `prioritizationFeeLamports`, `rentFeeLamports`, `transactionVersion`, `routePlan` [LIVE].

```ts
const JUP = "https://api.jup.ag/swap/v2";
const headers = process.env.JUP_API_KEY ? { "x-api-key": process.env.JUP_API_KEY } : {};

export async function getOrder(p: { inputMint: string; outputMint: string; amount: bigint; taker?: string }) {
  const qs = new URLSearchParams({ inputMint: p.inputMint, outputMint: p.outputMint, amount: p.amount.toString() });
  if (p.taker) qs.set("taker", p.taker);
  const r = await fetch(`${JUP}/order?${qs}`, { headers });
  const o = await r.json();
  if (!r.ok) throw new Error(o.error ?? `order ${r.status}`);
  if (p.taker && !o.transaction) throw new Error(o.errorMessage ?? "no transaction built"); // errorCode 1/2/3
  return o; // o.transaction (base64, unsigned), o.requestId, o.outAmount, o.lastValidBlockHeight ...
}

export async function execute(signedTransactionB64: string, requestId: string) {
  const r = await fetch(`${JUP}/execute`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ signedTransaction: signedTransactionB64, requestId }),
  });
  return r.json(); // { status: "Success" | "Failed", signature, slot, code, ... }
}
```

`getOrder` matches calls I ran today. `execute` follows the OpenAPI schema; I could not call it without a funded signer [DOC].

**Expiry matters for the design.** The transaction carries a recent blockhash and dies at `lastValidBlockHeight` (roughly a minute). RFQ routes also carry a shorter `expireAt` [DOC]. Never create the transaction when the bot sends its message. Create it when the user's wallet asks for it.

**`/order` + wallet "sign and send".** Docs only describe `/execute` for `/order` transactions. A Metis-routed `/order` transaction has a single signer and simulated successfully on a public RPC today [LIVE], so broadcasting it yourself probably works, but it is undocumented. JupiterZ routes need a market-maker signature added during `/execute` and cannot be self-broadcast [DOC]. If the wallet will broadcast (Solana Pay, Solflare `signAndSendTransaction`), use `/build` or add `excludeRouters=jupiterz,dflow,okx`.

`/build` assembly (ran today, simulated OK, 787 bytes, 2 lookup tables) [LIVE]:

```ts
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionInstruction,
         TransactionMessage, VersionedTransaction } from "@solana/web3.js"; // v1.99.0
import bs58 from "bs58";

const toIx = (i: any) => new TransactionInstruction({
  programId: new PublicKey(i.programId),
  keys: i.accounts.map((a: any) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
  data: Buffer.from(i.data, "base64"),
});

export function assembleBuild(b: any, taker: string) {
  // The response includes the lookup table contents, so no extra RPC call is needed.
  const alts = Object.entries<string[]>(b.addressesByLookupTableAddress ?? {}).map(([key, addrs]) =>
    new AddressLookupTableAccount({ key: new PublicKey(key), state: {
      deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
      addresses: addrs.map((a) => new PublicKey(a)) } }));
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), // /build returns CU price only, not a limit
    ...b.computeBudgetInstructions.map(toIx), ...b.setupInstructions.map(toIx), toIx(b.swapInstruction),
    ...(b.cleanupInstruction ? [toIx(b.cleanupInstruction)] : []), ...b.otherInstructions.map(toIx),
  ];
  const recentBlockhash = bs58.encode(Uint8Array.from(b.blockhashWithMetadata.blockhash)); // byte array in response
  return new VersionedTransaction(
    new TransactionMessage({ payerKey: new PublicKey(taker), recentBlockhash, instructions: ixs }).compileToV0Message(alts));
}
```

Docs recommend simulating to set the compute limit at about 1.2x consumed (my sample used 156k units) and sanity-checking the returned compute unit price [DOC]. Other `/build` params: `slippageBps` (default 50), `maxAccounts`, `platformFeeBps`, `feeAccount`, `payer`, `destinationTokenAccount`, `nativeDestinationAccount`, `wrapAndUnwrapSol`, `dexes`, `excludeDexes` [DOC].

### 1.4 Fees and referral

- `/order` platform fee by pair: 0 bps (Jupiter tokens, pegged pairs), 2 (SOL-stable), 5 (LST-stable), 10 (most others), 50 (tokens under 24h old) [DOC]. Observed `feeBps: 10` for SOL to BONK [LIVE].
- `/build`: no Jupiter fee. Optional integrator fee via `platformFeeBps` + `feeAccount` (any token account you control) [DOC].
- Integrator fee on `/order`: `referralAccount` + `referralFee` (50 to 255 bps). Jupiter keeps 20% of it and charges no separate platform fee. Set up with `@jup-ag/referral-sdk@0.3.0` (`initializeReferralAccountWithName`, then `initializeReferralTokenAccountV2` per fee mint). If the fee mint's token account is missing the swap still goes through without your fee [DOC].
- Hackathon advice: skip integrator fees. Adding them is one query parameter later.

### 1.5 Mainnet only

"Jupiter is deployed on Solana **mainnet** only" [DOC]. There is no devnet or testnet API or liquidity. Test with tiny real amounts (0.01 SOL swaps cost cents). Devnet is only useful for the Squads plumbing with plain SOL transfers.

### 1.6 Other Jupiter endpoints worth using

- Token search and safety data: `GET https://api.jup.ag/tokens/v2/search?query=<symbol|name|mint[,mint...]>` [LIVE]. See section 3.
- Prices: `GET https://api.jup.ag/price/v3?ids=<mint,mint>` returns `usdPrice`, `decimals`, `priceChange24h`, `liquidity` [LIVE]. Use CoinGecko for the INR conversion since it is the sponsor.
- Wallet holdings: `GET https://api.jup.ag/ultra/v1/holdings/<address>` [LIVE]. The same path under `/swap/v2/holdings/<address>` also answered [LIVE], but I did not find it in the V2 docs, so treat the V2 path as [UNVERIFIED]. It returned HTTP 500 for one very large account.
- Token warnings: `GET https://api.jup.ag/ultra/v1/shield?mints=<mint,mint>` returns `{ warnings: { <mint>: [] } }` [LIVE].

---

## 2. Approval flow options

Constraint recap: the user is in Telegram on a phone, the wallet (Phantom or Solflare) is another app on the same phone, and the server must never hold a key that can move user funds by itself.

### Summary

| Option | Build effort (solo) | Taps per trade | Works from a Telegram button | Main risk |
|---|---|---|---|---|
| (b1) `browse` deeplink to our own sign page inside the wallet's browser | 1 to 1.5 days | 2 (button, approve) | Yes, HTTPS universal link | In-app browser behaviour untested on device |
| (b2) Native deeplinks: `connect` once, `signTransaction` per trade | 2 to 3 days | 2 | Yes, but URL is ~2.5k chars | Encryption plumbing; redirect lands in the phone browser, not Telegram |
| (a) Solana Pay transaction request / Actions endpoint | 0.5 day for the endpoint | QR scan | No (`solana:` scheme) | No working client on the same phone; blink infra offline |
| (c) Telegram Mini App | 3 to 4 days | 3+ | Yes | No wallet inside Telegram's webview; Phantom SDK onboarding closed |
| (d) Squads v4 multisig | 3 to 4 days on top of (b1) | 2 (or 0 within a spending limit) | Approval tx served through (b1) | Funds must move into a vault; more moving parts |

Recommendation: **ship (b1)**. Expose the same server endpoint in Solana Pay / Actions shape so a QR code works for desktop Telegram at almost no cost. Treat (d) as the stretch goal. Skip (c).

### 2a. Solana Pay transaction requests, Actions and Blinks

**Solana Pay transaction request** [DOC, SPEC.md in solana-foundation/pay]

- URL: `solana:<link>` where `<link>` is an absolute HTTPS URL; URL-encode it only if it has query parameters.
- `GET <link>` returns `{"label":"<name>","icon":"<absolute url to SVG/PNG/WebP>"}`.
- `POST <link>` with body `{"account":"<base58 pubkey>"}` returns `{"transaction":"<base64 serialized tx>","message":"<optional text>"}`.
- If the transaction has no signatures, the wallet replaces fee payer (with `account`) and recent blockhash. If it is partially signed, the wallet must not change them and must verify existing signatures.
- The wallet signs only as `account` and rejects the transaction if any other missing signature is expected.
- The wallet signs **and broadcasts**. So the transaction must be self-landing: use `/build`, not `/order` + `/execute`.

**Solana Actions** [DOC, solana.com/docs/tools/actions; types from `@solana/actions-spec@2.4.2`]

Same idea with richer metadata. The docs page moved from `/docs/advanced/actions` to `/docs/tools/actions`.

- URL scheme: `solana-action:<link>` (same encoding rule).
- `OPTIONS` on every Action endpoint must return CORS headers. Minimum per spec:
  - `Access-Control-Allow-Origin: *`
  - `Access-Control-Allow-Methods: GET,POST,PUT,OPTIONS`
  - `Access-Control-Allow-Headers: Content-Type, Authorization, Content-Encoding, Accept-Encoding`
- `@solana/actions@1.6.6` exports `ACTIONS_CORS_HEADERS`, which additionally allows `X-Accept-Action-Version, X-Accept-Blockchain-Ids` and sets `Access-Control-Expose-Headers: X-Action-Version, X-Blockchain-Ids`; `createActionHeaders({ chainId, actionVersion })` adds the `X-Action-Version` and `X-Blockchain-Ids` response headers. The reference deployment `solana-actions.vercel.app` serves exactly these [LIVE]. Those `X-` headers are not in the solana.com spec text; they come from the SDK.
- `GET` returns `ActionGetResponse`: `{ type?: "action", icon, title, description, label, disabled?, links?: { actions: LinkedAction[] }, error?: { message } }`. A `LinkedAction` is `{ type: "transaction" | "message" | "post" | "external-link", href, label, parameters?: [...] }`.
- `POST` body: `{ account: "<base58>", type?, data? }`.
- `POST` returns `ActionPostResponse`. For a transaction: `{ type: "transaction", transaction: "<base64>", message?, links?: { next } }`. `links.next` is `{ type: "post", href }` (same-origin callback that receives `{ account, signature, state? }` and returns the next action) or `{ type: "inline", action }`. A terminal action has `type: "completed"`.
- Same fee payer / blockhash / signer rules as Solana Pay.
- `actions.json` at the domain root (`https://your.site/actions.json`), served with `Access-Control-Allow-Origin: *` for GET and OPTIONS. Shape: `{ "rules": [ { "pathPattern": "/trade/*", "apiPath": "/api/actions/trade/*" } ] }`. `*` matches one path segment, `**` matches across segments; paths may be relative or absolute.
- A "blink" is any of: the bare `solana-action:` URL, a website URL mapped through `actions.json`, or an interstitial `https://<client>/?action=<url-encoded solana-action:...>`.

**How would a Telegram user on mobile open it? In practice, they can't reliably.**

- The bare `solana:` / `solana-action:` schemes cannot be put in a Telegram button [DOC]. Pasted as message text they are not clickable links [UNVERIFIED].
- The public interstitial was `dial.to/?action=...`. Dialect's sites are offline or blocking (finding 0.1) [LIVE]. The registry that gated unfurling on X is offline too.
- Blinks only ever unfurled inside browser-extension wallets on X/desktop. Telegram never rendered them.
- Whether Phantom or Solflare mobile still parse a blink URL opened in their in-app browser: [UNVERIFIED], and I would not depend on it.
- What does still work in principle: show the `solana:https://...` URL as a **QR code** and scan it with the wallet's scanner. That suits a user on desktop Telegram with the wallet on their phone. Wallet scanner support for transaction requests today: [UNVERIFIED on device].
- An HTTPS bounce page that sets `location.href = "solana:..."` might hand off to the wallet from Telegram's in-app browser: [UNVERIFIED], historically flaky on iOS.

Verdict: implement the POST contract (it is the same contract the sign page in 2b needs), offer a QR as a secondary path, and do not make it the primary mobile flow.

```ts
// Hono. One handler serves the in-wallet sign page, Solana Pay QR and Actions clients.
import { Hono } from "hono";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "Access-Control-Expose-Headers": "X-Action-Version, X-Blockchain-Ids",
  "X-Action-Version": "2.4",
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", // mainnet CAIP-2 id
};
const app = new Hono();
app.options("/api/tx/:token", (c) => c.body(null, 204, CORS));
app.get("/api/tx/:token", async (c) => {
  const it = await intents.get(c.req.param("token"));           // 404 if unknown / used / expired
  return c.json({ type: "action", icon: `${BASE}/icon.png`, label: "Approve", title: it.title,   // Actions fields
                  description: it.summary }, 200, CORS);          // Solana Pay only needs label + icon
});
app.post("/api/tx/:token", async (c) => {
  const it = await intents.get(c.req.param("token"));
  const { account } = await c.req.json();
  if (account !== it.walletPubkey) return c.json({ message: "Wrong wallet for this request" }, 403, CORS);
  const tx = await buildFreshSwapTx(it, account);                 // call Jupiter NOW, not when the bot replied
  return c.json({ type: "transaction", transaction: tx.base64, message: it.summary }, 200, CORS);
});
app.get("/actions.json", (c) => c.json({ rules: [{ pathPattern: "/t/*", apiPath: "/api/tx/*" }] }, 200, CORS));
```

The `X-Action-Version` value above is my choice of string; the SDK just stringifies whatever you pass [UNVERIFIED which value clients expect].

### 2b. Phantom / Solflare mobile deeplinks

Both wallets share the same deeplink design [DOC]:

- Phantom: `https://phantom.com/ul/v1/<method>` (old `phantom.app` links 301 to `phantom.com` [LIVE]). Custom scheme `phantom://v1/<method>` exists but is "not recommended".
- Solflare: `https://solflare.com/ul/v1/<method>`.
- Solana only.

#### b1. `browse` deeplink into our own sign page (recommended)

`https://phantom.com/ul/browse/<url-encoded page URL>?ref=<url-encoded origin>` [DOC]
`https://solflare.com/ul/v1/browse/<url-encoded page URL>?ref=<url-encoded origin>` [DOC]

- Opens the page inside the wallet's in-app browser, where the wallet injects its provider (`window.phantom.solana`, `window.solflare`). Needs no session and no encryption.
- Docs note these links "must either be handled by an app or clicked on by an end user", which is exactly a Telegram URL button.
- The URL is short and HTTPS, so it fits a Telegram inline button.

Flow:

1. Bot replies with the trade preview and two URL buttons (Phantom, Solflare) pointing at `BASE/t/<token>` wrapped in the browse deeplink.
2. Wallet opens the page. The page calls `provider.connect()` (silent after first approval for a trusted origin [UNVERIFIED]).
3. Page POSTs `{ account }` to `/api/tx/<token>`. Server checks the account matches the linked wallet, calls Jupiter `/order` now, returns the base64 transaction.
4. Page calls `provider.signTransaction(tx)`; the wallet shows its simulation (balance changes). This screen is the user's real approval.
5. Page POSTs the signed transaction to the server, which calls Jupiter `/execute` and sends the result to the Telegram chat.
6. Page shows "Done" with a `https://t.me/<bot>` link back.

```ts
// grammY 1.48
import { InlineKeyboard } from "grammy";
const page = `${BASE}/t/${intent.token}`;
const kb = new InlineKeyboard()
  .url("Approve in Phantom", `https://phantom.com/ul/browse/${encodeURIComponent(page)}?ref=${encodeURIComponent(BASE)}`)
  .url("Approve in Solflare", `https://solflare.com/ul/v1/browse/${encodeURIComponent(page)}?ref=${encodeURIComponent(BASE)}`)
  .row().text("Cancel", `cancel:${intent.id}`);
await ctx.reply(previewText, { reply_markup: kb });
```

```html
<!-- /t/:token  (served by us, runs inside the wallet's in-app browser) -->
<script src="https://unpkg.com/@solana/web3.js@1.99.0/lib/index.iife.min.js"></script>
<script type="module">
  const token = location.pathname.split("/").pop();
  const provider = window.phantom?.solana ?? window.solflare;
  if (!provider) { document.body.textContent = "Open this link from the Telegram button."; throw 0; }
  const b64 = { dec: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)), enc: (u) => btoa(String.fromCharCode(...u)) };
  const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());

  const res = await provider.connect();
  const account = (res?.publicKey ?? provider.publicKey).toString();
  const { transaction, message } = await post(`/api/tx/${token}`, { account });
  const tx = solanaWeb3.VersionedTransaction.deserialize(b64.dec(transaction));
  const signed = await provider.signTransaction(tx);                  // wallet shows simulation, user approves
  const out = await post(`/api/tx/${token}/submit`, { signedTransaction: b64.enc(signed.serialize()) });
  document.body.textContent = out.status === "Success" ? "Done. Go back to Telegram." : `Failed: ${out.error ?? out.code}`;
</script>
```

Status of that page sketch: the provider method names are from Phantom's docs [DOC]; the unpkg URL resolves and the 1.99.0 IIFE bundle defines the global `solanaWeb3` [LIVE]; `window.solflare` parity and the whole thing running inside a mobile in-app browser are [UNVERIFIED]. Test on day 1.

Known risks:

- **New-domain warning.** Phantom shows "This domain is new or has not been reviewed yet" for freshly seen domains; it "typically disappears after a few days", and there is a review form if it lasts over a week [DOC]. Put the domain live on day 1.
- **Lighthouse.** Phantom "may" append Lighthouse assertion instructions to a transaction "before being submitted to the network" [DOC]. Jupiter `/execute` rejects modified transactions [DOC]. Whether Phantom alters a transaction on plain `signTransaction` is [UNVERIFIED]. jup.ag itself uses sign-then-execute with Phantom, which suggests it is fine [UNVERIFIED]. Fallback if `/execute` rejects: switch that wallet to `/build` + `provider.signAndSendTransaction(tx)` and confirm the returned signature via RPC. Keep the swap source behind one function so this is a small change.
- The user ends up in the wallet app and has to switch back to Telegram. Push the result into the chat so the switch feels natural.

#### b2. Native deeplink protocol (`connect` + `signTransaction`)

[DOC] for everything below unless marked.

- `connect`: `https://phantom.com/ul/v1/connect?app_url=&dapp_encryption_public_key=&redirect_link=&cluster=mainnet-beta`. On approve, the wallet opens `redirect_link` with `phantom_encryption_public_key`, `nonce`, `data` (all base58). Decrypted `data` is `{ public_key, session }`. Sessions do not expire.
- `signTransaction`: `https://phantom.com/ul/v1/signTransaction?dapp_encryption_public_key=&nonce=&redirect_link=&payload=`. `payload` is the encrypted JSON `{ transaction: "<base58 serialized tx>", session }`. On approve, `redirect_link` receives `nonce` and `data`; decrypted `data` is `{ transaction: "<base58 signed tx>" }`. Phantom does not broadcast.
- On reject, `redirect_link` receives `errorCode` and `errorMessage`.
- Encryption: x25519 Diffie-Hellman + NaCl box (`tweetnacl`). Generate one dapp keypair per session.
- `signAndSendTransaction` deeplink: deprecated on Phantom, still documented on Solflare.
- With an HTTPS `redirect_link` the result "opens in the mobile browser instead of redirecting back to your app". For a bot that is acceptable: the callback page says "Done" and links to `https://t.me/<bot>`.
- Size limits: Android about 500 KB, iOS about 1 MB. Not a concern.

This variant fits Jupiter `/order` + `/execute` naturally (sign only, server lands it). Costs:

- The transaction is embedded in the link, so it must exist when the link is created. A button sent with the preview goes stale in about a minute. Workaround: the button points at `BASE/go/<token>`, which builds a fresh transaction and redirects to the Phantom link. Whether a server redirect to a universal link opens the app from Telegram's in-app browser on iOS is [UNVERIFIED]; a page with a tappable "Open Phantom" link is the safe version.
- URL length: a realistic `signTransaction` link for a 1100-byte transaction is about 2,550 characters (computed locally [LIVE]). Telegram's URL button limit is not documented [UNVERIFIED]. The redirect page avoids the issue.
- The server stores the dapp x25519 secret and the session token. Neither can move funds; the wallet still shows an approval sheet every time. This is compatible with the "no fund-moving key on the server" rule.

```ts
import nacl from "tweetnacl"; import bs58 from "bs58";   // round trip verified locally with a simulated wallet side
// connect (once per user)
const dapp = nacl.box.keyPair();                         // store secretKey with the pending link, keyed by `state`
const connectUrl = "https://phantom.com/ul/v1/connect?" + new URLSearchParams({
  app_url: BASE, dapp_encryption_public_key: bs58.encode(dapp.publicKey),
  redirect_link: `${BASE}/cb/connect?state=${state}`, cluster: "mainnet-beta" });
// callback: ?phantom_encryption_public_key=&nonce=&data=
const shared = nacl.box.before(bs58.decode(q.phantom_encryption_public_key), dapp.secretKey);
const { public_key, session } = JSON.parse(Buffer.from(
  nacl.box.open.after(bs58.decode(q.data), bs58.decode(q.nonce), shared)!).toString());
// signTransaction (per trade)
const nonce = nacl.randomBytes(24);
const payload = nacl.box.after(Buffer.from(JSON.stringify({ transaction: bs58.encode(txBytes), session })), nonce, shared);
const signUrl = "https://phantom.com/ul/v1/signTransaction?" + new URLSearchParams({
  dapp_encryption_public_key: bs58.encode(dapp.publicKey), nonce: bs58.encode(nonce),
  redirect_link: `${BASE}/cb/sign?i=${intent.token}`, payload: bs58.encode(payload) });
// callback: decrypt q.data the same way -> { transaction: base58 signed tx } -> base64 -> Jupiter /execute
```

Build b2 only if b1 fails on device.

### 2c. Telegram Mini App + wallet adapter / Phantom connect

- A Mini App runs in Telegram's webview. No wallet extension is injected there, so `@solana/wallet-adapter-*` finds nothing to connect to [UNVERIFIED, but this is how webviews work].
- Phantom Connect SDKs (`@phantom/browser-sdk@2.0.5`, `@phantom/react-sdk@2.0.5`: Google/Apple login with an embedded wallet) would give in-webview signing, but every SDK needs an `appId` from Phantom Portal and "Phantom Portal is not accepting new applications at this time" [DOC]. Blocked unless you already have an App ID.
- Solana Mobile Wallet Adapter (`@solana-mobile/wallet-adapter-mobile@3.0.1`) is Android-only by design [UNVERIFIED for Telegram's webview].
- Reown AppKit (`@reown/appkit@2.0.0`, WalletConnect) might work in a Mini App: not researched, [UNVERIFIED].
- Embedded-wallet vendors (Privy, Dynamic, Turnkey; Helius wallet kit is paid-plan only [DOC]) change the custody story and add vendor setup. Not researched.
- What remains is a Mini App that shows a nice confirmation and then calls `Telegram.WebApp.openLink(<phantom universal link>)`, which "opens a link in an external browser" [DOC]. That is option (b) with an extra screen and an extra tap.
- If you ever do build one: validate `Telegram.WebApp.initData` server-side with the HMAC-SHA-256 check from the Mini Apps docs [DOC] before trusting the user id.

Verdict: 3 to 4 days for worse UX than b1. Skip.

### 2d. Squads Protocol v4 multisig

Facts:

- Program `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`, deployed on mainnet and devnet [LIVE].
- SDK `@sqds/multisig@2.1.4` (latest; published Aug 2025; repo `Squads-Protocol/v4` last pushed Nov 2026). Depends on `@solana/web3.js ^1.70.3` and `@solana/spl-token ^0.3.6` [LIVE npm].
- Namespaces: `multisig.rpc.*` (build + send with `Signer`s), `multisig.instructions.*` (returns `TransactionInstruction`), `multisig.transactions.*` (returns unsigned `VersionedTransaction`), `multisig.accounts.*`, PDA helpers `getMultisigPda`, `getVaultPda`, `getTransactionPda`, `getProposalPda`, `getSpendingLimitPda`, `getProgramConfigPda` [LIVE from the package].
- Use `multisigCreateV2`; `multisigCreate` is deprecated [DOC].
- `@sqds/grid@3.2.0` exists (Squads' hosted smart-account API). Not researched [UNVERIFIED].

Key calls (signatures read from the 2.1.4 type definitions):

| Call | Signers | Notes |
|---|---|---|
| `multisigCreateV2({ treasury, createKey, creator, multisigPda, configAuthority, threshold, members, timeLock, rentCollector })` | `creator`, `createKey` | `treasury` comes from the on-chain ProgramConfig |
| `vaultTransactionCreate({ multisigPda, transactionIndex, creator, vaultIndex, ephemeralSigners, transactionMessage, addressLookupTableAccounts })` | `creator` (needs Initiate) | Inner message uses the vault PDA as payer |
| `proposalCreate({ multisigPda, transactionIndex, creator })` | `creator` | |
| `proposalApprove({ multisigPda, transactionIndex, member })` | `member` (needs Vote) | |
| `vaultTransactionExecute({ connection, multisigPda, transactionIndex, member })` | `member` (needs Execute) | Proposal must be Approved; instruction builder is async and returns lookup tables |
| `multisigAddSpendingLimit({ multisigPda, configAuthority, spendingLimit, rentPayer, createKey, vaultIndex, mint, amount, period, members, destinations })` | `configAuthority`, `rentPayer` | Controlled multisigs only [DOC] |
| `spendingLimitUse({ multisigPda, member, spendingLimit, mint?, vaultIndex, amount, decimals, destination })` | `member` only | Omit `mint` for SOL |
| `configTransactionCreate({ ..., actions: [{ __kind: "AddSpendingLimit", ... }] })` | `creator` | Route for autonomous multisigs |

Costs, measured on mainnet today:

- Multisig creation fee (ProgramConfig `multisigCreationFee`): **0 lamports** [LIVE].
- Rent for a 2-member multisig account (198 bytes): **0.00165608 SOL**, plus 0.00001 SOL signature fees [SIM].
- Per proposal: rent for one VaultTransaction account and one Proposal account. My estimate is 0.003 to 0.005 SOL locked per trade, reclaimable with `vaultTransactionAccountsClose` if a `rentCollector` was set at creation [UNVERIFIED estimate].
- Vault token accounts: 0.00148844 SOL each [LIVE rent figure].

**Permission layout: prefer "user votes, agent proposes" over 2-of-2.**

- Strict 2-of-2 (user + agent both vote, threshold 2) works [SIM], but if the server key is lost the vault is frozen forever. That is a custody risk you create for the user.
- Better: `threshold: 1`, user has all permissions, agent has `Initiate | Execute` and no `Vote`. The agent can propose and can execute an approved proposal, but can never approve. The user alone can always move funds. Accepted by the program for both autonomous and controlled multisigs [SIM].
- The program enforces `1 <= threshold <= members with Vote` (error 6003 `InvalidThreshold` otherwise) [SIM].

Per-trade flow:

1. Server calls Jupiter `/build` with `taker = vaultPda` and `maxAccounts=24`.
2. Agent sends one transaction: `vaultTransactionCreate` + `proposalCreate`. Measured 707 to 781 bytes with `maxAccounts=24`, even with an agent approve instruction added; with the default 64 accounts the route did not fit [LIVE build, offline size check].
3. User approval via our link: `multisig.transactions.proposalApprove({ blockhash, feePayer: user, multisigPda, transactionIndex, member: user })` returns an unsigned v0 transaction, 247 bytes, one signer [LIVE build]. Serve it through the same `/api/tx/:token` endpoint and b1 sign page. So yes, the approval can be a link we generate.
4. Server sees the proposal is Approved and the agent calls `vaultTransactionExecute`.

Caveats:

- Funds must sit in the vault, not the user's wallet. The user deposits once. "Sell half my WIF" then means half of the vault's WIF.
- The vault needs SOL for token-account rent and wrapping.
- The swap's minimum-out is fixed when the proposal is created. Squads docs warn that instructions "may become stale due to external program checks like slippage" [DOC]. Slow approval means a failed execute and a re-proposal. Use wider slippage and tell the user to approve within a few minutes.
- I simulated creation and built every instruction, but did not run the propose, approve, execute sequence on-chain (needs funded keys). Execute with a Jupiter route inside is [UNVERIFIED].

**Spending limits (the "no tap under X per day" feature).**

- A SpendingLimit account holds `{ vaultIndex, mint, amount, period, remainingAmount, lastReset, members[], destinations[] }`. `Period` is `OneTime | Day | Week | Month` [LIVE from SDK types].
- `spendingLimitUse` is a **transfer**: it moves up to the remaining amount of one mint from the vault to a destination, signed by one allowed member. It cannot run a swap [LIVE from SDK: sole signer is `member`].
- To swap under a limit: set `members: [agent]` and `destinations: [agent]`. The agent pulls funds to its own wallet, swaps with Jupiter `/order` using `taker = agent` and `receiver = vaultPda`, so the output lands back in the vault [`receiver` is DOC].
- A single atomic transaction should be possible with `/build`: `spendingLimitUse` followed by the swap instructions with `destinationTokenAccount` set to the vault's token account, signed by the agent only [UNVERIFIED].
- Limits are per mint. Practical for buys funded from SOL or USDC; sells of arbitrary tokens would need a limit per token.
- Adding the limit: make the multisig controlled with `configAuthority = user`, and have the user sign one `multisigAddSpendingLimit` transaction through the link (instruction builds with the user as the only signer [LIVE build]). For an autonomous multisig, go through `configTransactionCreate` + proposal + approve + `configTransactionExecute`.
- **This weakens the core rule on purpose.** Within the limit the server key alone can move user funds (up to X per period, to itself). Make it an explicit opt-in with a small default, and say so in the demo.

```ts
import * as multisig from "@sqds/multisig";                       // 2.1.4
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js"; // 1.99.0
const { Permission, Permissions } = multisig.types;

// --- create (agent pays ~0.0017 SOL; creation layout passed mainnet simulation) ---
const createKey = Keypair.generate();
const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
const cfg = await multisig.accounts.ProgramConfig.fromAccountAddress(conn, multisig.getProgramConfigPda({})[0]);
await multisig.rpc.multisigCreateV2({
  connection: conn, treasury: cfg.treasury, createKey, creator: agent, multisigPda,
  configAuthority: userPk,            // controlled: lets the user add spending limits with one signature
  threshold: 1, timeLock: 0, rentCollector: userPk,
  members: [
    { key: userPk, permissions: Permissions.all() },
    { key: agent.publicKey, permissions: Permissions.fromPermissions([Permission.Initiate, Permission.Execute]) },
  ],
});

// --- propose a swap (agent signs; one transaction) ---
const info = await multisig.accounts.Multisig.fromAccountAddress(conn, multisigPda);
const transactionIndex = BigInt(info.transactionIndex.toString()) + 1n;
const b = await jupBuild({ inputMint, outputMint, amount, taker: vaultPda.toBase58(), maxAccounts: 24 });
const inner = new TransactionMessage({ payerKey: vaultPda, recentBlockhash: PublicKey.default.toBase58(),
  instructions: [...b.setupInstructions, b.swapInstruction, b.cleanupInstruction].filter(Boolean).map(toIx) });
const createIx = multisig.instructions.vaultTransactionCreate({ multisigPda, transactionIndex, creator: agent.publicKey,
  vaultIndex: 0, ephemeralSigners: 0, transactionMessage: inner, addressLookupTableAccounts: altsFrom(b) });
const proposeIx = multisig.instructions.proposalCreate({ multisigPda, transactionIndex, creator: agent.publicKey });
// send [createIx, proposeIx] signed by agent

// --- user approval, served by /api/tx/:token (unsigned, 247 bytes, user is the only signer) ---
const { blockhash } = await conn.getLatestBlockhash();
const approveTx: VersionedTransaction = multisig.transactions.proposalApprove({
  blockhash, feePayer: userPk, multisigPda, transactionIndex, member: userPk });
// Not a Jupiter /order tx: have the page use signAndSendTransaction, or sign then sendRawTransaction on our RPC.

// --- execute once Approved (agent signs) ---
await multisig.rpc.vaultTransactionExecute({ connection: conn, feePayer: agent, multisigPda, transactionIndex, member: agent.publicKey });

// --- spending limit: user signs once; afterwards the agent can pull up to 0.1 SOL per day ---
const slCreateKey = Keypair.generate().publicKey;
const [spendingLimit] = multisig.getSpendingLimitPda({ multisigPda, createKey: slCreateKey });
const addLimitIx = multisig.instructions.multisigAddSpendingLimit({ multisigPda, configAuthority: userPk, spendingLimit,
  rentPayer: userPk, createKey: slCreateKey, vaultIndex: 0, mint: PublicKey.default /* SOL */, amount: 100_000_000n,
  period: multisig.generated.Period.Day, members: [agent.publicKey], destinations: [agent.publicKey] });
await multisig.rpc.spendingLimitUse({ connection: conn, feePayer: agent, member: agent, multisigPda, spendingLimit,
  vaultIndex: 0, amount: 10_000_000, decimals: 9, destination: agent.publicKey });
```

`PublicKey.default` as the SOL mint follows the SDK comment "omit `mint` if it's for SOL" on `spendingLimitUse`; the exact value `multisigAddSpendingLimit` expects for SOL is [UNVERIFIED], check the Squads reference before using it.

---

## 3. Reading balances and token metadata

### 3.1 Wallet balances (for "sell half my WIF")

| Source | Call | Notes |
|---|---|---|
| Any RPC | `getTokenAccountsByOwner(owner, { programId }, { encoding: "jsonParsed" })` | Run twice: Token program `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` and Token-2022 `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`. Returns mint, raw `amount`, `decimals` per account [LIVE on the public RPC for the Token program] |
| Any RPC | `getBalance(owner)` | SOL in lamports |
| Jupiter | `GET https://api.jup.ag/ultra/v1/holdings/<owner>` | One call: SOL plus every token account, with `isFrozen`, `decimals`, `programId` [LIVE] |
| Helius DAS | `getAssetsByOwner` with `showFungible: true` | Balances plus metadata and price; 10 credits per call [DOC] |

```ts
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const rpc = (method: string, params: unknown[]) =>
  fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json()).then((j) => j.result);

export async function rawBalance(owner: string, mint: string): Promise<bigint> {
  let total = 0n;
  for (const programId of TOKEN_PROGRAMS) {
    const res = await rpc("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed" }]);
    for (const a of res.value) {
      const info = a.account.data.parsed.info;
      if (info.mint === mint && info.state !== "frozen") total += BigInt(info.tokenAmount.amount);
    }
  }
  return total;
}
const sellAmount = (await rawBalance(user, WIF_MINT)) / 2n;   // integer maths on raw units; pass to /order as `amount`
```

Notes:

- Do the halving on raw integer units with `BigInt`, never on `uiAmount` floats.
- Filtering with `{ mint }` instead of `{ programId }` is cheaper if you only want one token.
- For "sell all my SOL", leave a reserve for fees and rent (0.005 to 0.01 SOL).
- Re-read the balance when building the transaction, not only when parsing the message.

### 3.2 Symbol to mint

Never trust a ticker alone; scam tokens reuse them.

`GET https://api.jup.ag/tokens/v2/search?query=BONK` returns about 20 candidates with `isVerified`, `organicScore`, `liquidity`, `tags` [LIVE]. Pick verified + highest liquidity, show name and short mint in the preview, and ask the user to choose when more than one plausible match exists. The query also accepts up to 100 comma-separated mints for exact lookups [DOC]. CoinGecko's contract-address data can cross-check (see `coingecko.md`).

### 3.3 Token metadata and risk signals

**Jupiter Tokens V2** (one keyless call, easiest) [LIVE]. Fields seen today for BONK and USDC:

- `id` (mint), `name`, `symbol`, `decimals`, `tokenProgram`, `icon`
- `mintAuthority`, `freezeAuthority`: present only when set (USDC has both; BONK has neither key)
- `audit.mintAuthorityDisabled`, `audit.freezeAuthorityDisabled`, `audit.topHoldersPercentage` (BONK: 30.5), `audit.devBalancePercentage`, `audit.devMints`; `audit.isSus` only when flagged [DOC]
- `holderCount`, `liquidity`, `mcap`, `fdv`, `usdPrice`, `circSupply`, `totalSupply`
- `organicScore`, `organicScoreLabel`, `isVerified`, `tags`, `firstPool.createdAt`, `stats5m/1h/6h/24h`

How `topHoldersPercentage` is defined (top 10? pools excluded?) is not stated: [UNVERIFIED].

**Plain RPC** (ground truth for authorities):

- `getAccountInfo(mint, { encoding: "jsonParsed" })` returns `decimals`, `mintAuthority`, `freezeAuthority`, `supply`, and the owning program [LIVE]. For Token-2022 mints the parsed data also lists `extensions` (transfer fee, permanent delegate, transfer hook) [UNVERIFIED today]; treat permanent delegate and transfer hook as red flags.
- `getTokenSupply(mint)` [LIVE].
- `getTokenLargestAccounts(mint)` returns the 20 largest token accounts. Concentration = sum of top N / supply. The **public RPC rejects this method** with 429 "Too many requests for a specific RPC call" on every attempt [LIVE]; you need a provider key for it. Caveat: the largest accounts are often AMM pools, exchange wallets or burn addresses, so raw concentration overstates risk unless you label them.

**Helius DAS** `getAsset` (`POST https://mainnet.helius-rpc.com/?api-key=KEY`, `params: { id: mint }`): `token_info.{ supply, decimals, token_program, mint_authority, freeze_authority, price_info }`, `content.metadata.{ name, symbol }`, `authorities`, `mutable`. Price only for the top 10k tokens by volume, cached up to 600 s [DOC].

Suggested pre-trade check for the bot's preview: `isVerified`, mint authority disabled, freeze authority disabled, `topHoldersPercentage`, liquidity versus trade size, token age, Shield warnings, and the `priceImpact` from the `/order` quote.

### 3.4 Which free RPC

- **Helius free plan**: 1M credits per month, 10 req/s RPC, 2 req/s DAS and Wallet API, `sendTransaction` starts at 5/s, standard RPC calls 1 credit, DAS calls 10 credits [DOC]. Endpoint `https://mainnet.helius-rpc.com/?api-key=KEY`. Plenty for a hackathon. I did not create a key, so the endpoint itself is not exercised here.
- **Public `https://api.mainnet-beta.solana.com`**: fine for `getAccountInfo`, `getTokenAccountsByOwner`, `getTokenSupply`, `simulateTransaction`, `getLatestBlockhash` at low volume [LIVE]; blocks `getTokenLargestAccounts`; rate-limited and not for production. Use only as a fallback.
- Keep the RPC key on the server. With the b1 flow the sign page needs no RPC at all.
- `helius-sdk@5.0.0` peers on `@solana/kit ^6.9.0`, which is behind the current kit 8.6.0. Use plain `fetch` JSON-RPC instead of the SDK.

---

## 4. Recommended MVP architecture

### 4.1 Shape

```
Telegram user ── text ──> grammY bot ──> intent parser ──> Jupiter tokens/v2 search (resolve mint, risk data)
                                                      ├──> CoinGecko (INR price)   Helius RPC (balances)
                                                      └──> Jupiter /order without taker (quote for the preview)
        <── preview + [Approve in Phantom] [Approve in Solflare] [Cancel] ──┘   intent saved: token, tg user,
                                                                                wallet, mints, amount, expiry
tap ──> phantom.com/ul/browse/<BASE/t/token> ──> sign page in wallet browser
            page: connect() ──> POST /api/tx/:token {account}
                                   server: check account == linked wallet, intent unused and fresh,
                                           re-read balance, Jupiter /order WITH taker (fresh blockhash)
            page: signTransaction(tx) ──> POST /api/tx/:token/submit {signedTransaction}
                                   server: Jupiter /execute ──> mark intent used ──> bot sends result to chat
```

Alexa later: the voice skill only creates the intent; the approval link is still pushed to the user's Telegram chat. Nothing in the signing path changes.

### 4.2 Rules that keep it safe

- The server holds no user key. For the MVP it holds no Solana key at all.
- One-time onboarding (`/connect`): browse link to a page that calls `connect()` then `signMessage("Link wallet to Telegram <id>, nonce <n>")`; verify the ed25519 signature server-side and store `telegram_id -> pubkey`. Verification with `tweetnacl` checked locally [LIVE].
- Intent tokens: at least 128 random bits, single use, short expiry (about 10 minutes), bound to the Telegram user and the linked pubkey.
- The transaction is built only from the stored intent. Nothing in the URL or POST body other than `account` influences it, and `account` must equal the linked wallet.
- Build the transaction at tap time. Re-quote, and refuse if the new `outAmount` is worse than the previewed one by more than a set tolerance.
- The wallet's simulation screen is the user's confirmation. The preview text in Telegram must show the same amounts.
- Verify the `/execute` result (or the signature via RPC) before telling the user it succeeded.

### 4.3 Packages

Checked on npm today. Pin exact versions.

| Purpose | Package | Version | Note |
|---|---|---|---|
| Telegram bot | `grammy` | 1.48.0 | `telegraf` is 4.16.3; either works |
| HTTP server | `hono` + `@hono/node-server` | 4.13.23 / 2.1.11 | Any framework is fine |
| Solana SDK | `@solana/web3.js` | **1.99.0** (pin) | See below |
| SPL token helpers | `@solana/spl-token` | 0.4.15 | Only if you build transfers yourself; installs cleanly next to web3.js 1.99.0 |
| Deeplink crypto, signature checks | `tweetnacl` | 1.0.3 | |
| Base58 | `bs58` | 6.0.0 | |
| Validation | `zod` | 4.6.7 | |
| Storage | `better-sqlite3` | 13.2.0 | Intents, wallet links |
| QR for desktop users | `qrcode` | 1.5.4 | Encode `solana:https://...` |
| Dev | `typescript` / `tsx` | 7.0.2 / 4.23.15 | TypeScript 7.0.2 was published today; if tooling misbehaves, drop to the latest 5.x |
| Actions helpers (optional) | `@solana/actions` | 1.6.6 | Last published Jun 2025; depends on web3.js `^1.61`. The headers are easy to hand-write |
| Squads upgrade | `@sqds/multisig` | 2.1.4 | Depends on web3.js `^1.70.3`, spl-token `^0.3.6` |
| Jupiter referral (optional) | `@jup-ag/referral-sdk` | 0.3.0 | Depends on web3.js `^1.77.3`, anchor 0.28 |

Not needed: `@jup-ag/api` (plain `fetch` is simpler), `@solana/pay` 1.2.0 (now built on `@solana/kit` 8 and focused on transfers; a transaction-request URL is just the string `solana:<https url>`), `helius-sdk`, `@dialectlabs/blinks` 0.22.5 (last published Apr 2025; backing services offline).

**web3.js version choice.** `@solana/web3.js@latest` is 3.2.1: same class-style API rebuilt on `@solana/kit` 8.6, with breaking changes (async keypairs, `bigint` amounts, `Uint8Array` instead of `Buffer`). Its README says v1 "receives critical fixes only" and explicitly tells AI coding agents not to downgrade to v1. I am recommending v1.99.0 anyway, for this project, for concrete reasons:

- `@sqds/multisig`, `@solana/actions` and `@jup-ag/referral-sdk` all depend on web3.js v1 and exchange v1 `PublicKey` / `TransactionInstruction` objects. With v3 at the top level npm installs a second, nested v1 and the types and `instanceof` checks stop matching.
- Everything in this document was run against 1.99.0 (`npm i @sqds/multisig@2.1.4 @solana/web3.js@1.99.0 @solana/spl-token@0.4.15` dedupes to a single web3.js).
- The MVP server barely touches the SDK: it passes base64 strings between Jupiter and the wallet.

If you drop the Squads upgrade, v3 or `@solana/kit` is a reasonable choice and the README's advice applies. This is your call; flagging it because it contradicts the package's own guidance.

### 4.4 Suggested order of work

1. Day 1: domain + HTTPS live; hello-world sign page; tap a browse link from a real Telegram chat on iOS and Android, in Phantom and Solflare; confirm `connect()` and `signTransaction` work in the in-app browser. This is the single biggest unknown. If it fails, fall back to b2.
2. Day 1: Jupiter free API key, Helius free key.
3. Days 2 to 4: intent parsing, token resolution, quote preview, wallet linking, `/api/tx` + `/submit`, end-to-end 0.01 SOL swap on mainnet.
4. Days 5 to 6: "sell half", risk checks in the preview, error paths (insufficient funds, expired intent, `/execute` failure, wrong wallet).
5. Days 7 to 8: Alexa skill creating intents; or the Squads vault with the "user votes, agent proposes" layout and one spending limit as the headline feature.
6. Days 9 to 10: demo video, README, buffer.

### 4.5 Open items to test, in priority order

1. b1 on real devices (both wallets, both platforms), including whether `connect()` is silent on repeat visits.
2. Jupiter `/execute` accepting a Phantom-signed `/order` transaction (the Lighthouse question).
3. Phantom's new-domain warning on your domain, and how long it lasts.
4. Squads propose, approve, execute with a Jupiter route on mainnet at small size.
5. Atomic `spendingLimitUse` + `/build` swap in one agent-signed transaction.
6. Wallet QR scanners handling `solana:https://...` transaction requests.

---

## Sources

Jupiter
- https://developers.jup.ag/llms.txt
- https://developers.jup.ag/docs/swap/index.md
- https://developers.jup.ag/docs/swap/order-and-execute.md
- https://developers.jup.ag/docs/swap/build/index.md
- https://developers.jup.ag/docs/api-reference/swap/order.md
- https://developers.jup.ag/docs/api-reference/swap/execute.md
- https://developers.jup.ag/docs/api-reference/swap/build.md
- https://developers.jup.ag/docs/swap/migration/ultra-to-order.md
- https://developers.jup.ag/docs/swap/migration/metis-to-build.md
- https://developers.jup.ag/docs/portal/migration.md
- https://developers.jup.ag/docs/tokens/index.md
- https://developers.jup.ag/docs/get-started/development-basics.md
- https://developers.jup.ag/docs/ultra-api/

Solana Pay, Actions
- https://github.com/solana-foundation/solana-com/blob/main/apps/docs/content/docs/en/tools/actions.mdx (source of solana.com/docs/tools/actions; solana.com itself returned 429 to automated fetches)
- https://github.com/solana-developers/solana-actions (packages/actions-spec/index.d.ts)
- https://github.com/solana-foundation/pay/blob/main/typescript/packages/solana-pay/spec/SPEC.md
- https://solana-actions.vercel.app/actions.json (reference deployment, headers inspected)

Wallets
- https://docs.phantom.com/llms.txt
- https://docs.phantom.com/phantom-deeplinks/deeplinks-ios-and-android.md
- https://docs.phantom.com/phantom-deeplinks/provider-methods/connect.md
- https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction.md
- https://docs.phantom.com/phantom-deeplinks/provider-methods/signandsendtransaction.md
- https://docs.phantom.com/phantom-deeplinks/other-methods/browse.md
- https://docs.phantom.com/phantom-deeplinks/specifying-redirects.md
- https://docs.phantom.com/phantom-deeplinks/encryption.md
- https://docs.phantom.com/phantom-deeplinks/limitations.md
- https://docs.phantom.com/phantom-portal/get-app-id.md
- https://docs.phantom.com/developer-powertools/domain-and-transaction-warnings.md
- https://docs.phantom.com/developer-powertools/lighthouse.md
- https://docs.phantom.com/solana/sending-a-transaction-1.md
- https://docs.solflare.com/solflare/technical/deeplinks
- https://docs.solflare.com/solflare/technical/deeplinks/provider-methods
- https://docs.solflare.com/solflare/technical/deeplinks/other-methods/browse

Telegram
- https://core.telegram.org/bots/api (Bot API 10.5, 22 Nov 2026; `InlineKeyboardButton.url`)
- https://core.telegram.org/bots/webapps (`openLink`, `initData` validation)

Squads
- https://docs.squads.so/main/development/typescript/overview
- https://docs.squads.so/main/development/typescript/instructions/create-multisig
- https://docs.squads.so/main/development/typescript/instructions/execute-vault-transaction
- https://docs.squads.so/main/development/typescript/instructions/controlled-multisig-instructions/add-spending-limit
- `@sqds/multisig@2.1.4` type definitions (npm tarball)
- https://github.com/Squads-Protocol/v4

RPC
- https://www.helius.dev/docs/llms.txt
- https://www.helius.dev/docs/billing/plans.md
- https://www.helius.dev/docs/billing/rate-limits.md
- https://www.helius.dev/docs/billing/credits.md
- https://www.helius.dev/docs/api-reference/das/getasset.md

Dialect / Blinks status (checked by direct request and DNS lookup, 4 Dec 2026)
- https://dialect.to (503 `DEPLOYMENT_PAUSED`), https://dial.to (403), https://www.blinks.xyz (redirects to a domain-for-sale page)
- https://solanacompass.com/projects/dialect (third-party snapshot reporting the same in Nov 2026; its claim that Solana Labs acquired Dialect is not confirmed here)

npm registry queries for every version quoted above were run on 4 Dec 2026.
