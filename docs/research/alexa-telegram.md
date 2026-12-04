# Alexa + Telegram front-ends on one Node/TS backend: research findings

Researched 4 Dec 2026 against live docs and the npm registry. Deadline is 15 Dec 2026.

**How to read the tags**

- **[V]** verified today: read on the vendor's live documentation, read from the npm registry or the installed package's source/types, or run locally.
- **[U]** unverified: prior knowledge, inference, or something the docs did not state. Check before relying on it.

All TypeScript sketches below were type-checked with `tsc --strict` (TypeScript 7.0.2, Node 22.18) against the exact package versions listed. The Alexa endpoint was also run locally on Express 5.3 and exercised with curl. Nothing was run against the live Telegram, Alexa or Anthropic services.

---

## 0. Decisions in one screen

| Topic | Recommendation |
|---|---|
| Telegram framework | **grammY 1.48.0**. Telegraf's last release is from Feb 2024 and targets Bot API 7.1; the current Bot API is 10.5. |
| Telegram transport | **Long polling** with `@grammyjs/runner` by default (no public URL, works in `docker compose up`). Webhook mode behind an env flag. |
| Alexa SDK | `ask-sdk-core` 2.14.0 + `ask-sdk-model` 1.86.0 + `ask-sdk-express-adapter` 2.14.0, mounted as `POST /alexa` on the same Express app. |
| Alexa hosting | **Our own HTTPS endpoint** on the same server as the bot. Not Lambda, not Alexa-hosted. |
| Free-form token names | **Custom slot type `TOKEN`** (not an enumeration, so unknown names still come through), plus one optional `AMAZON.SearchQuery` catch-all intent. |
| Linking Alexa to Telegram | **One-time 6-digit pairing code** spoken by Alexa, typed into the bot as `/link 123456`. Skip OAuth account linking. |
| Voice trade safety | Voice only *proposes*. Alexa reads the order back, asks yes/no, then sends a Telegram message with the sign link. Signing happens only on the phone. |
| Judges and Alexa | Judges cannot use a development-stage skill. Offer a **beta-test invite** (needs their Amazon email) and ship a **demo video**. Telegram stays the primary test path. |
| Hosting | **Fly.io** always-on small machine (about $2.19/month for 256 MB) or **Railway Hobby** ($5/month). Avoid Render's free tier. |
| Claude | `claude-opus-5-5` by default, `effort: "low"`, structured outputs for intent parsing. Latency on the Alexa path needs measuring (see section 6). |

**Three risks to settle in the first two days**

1. **Alexa+ accounts.** Amazon's developer blog says skills "remain available to customers using the original Alexa experience" and that developers must apply for skills to be considered for direct invocation on Alexa+ [V]. Whether a development or beta skill can be invoked from an account that has been upgraded to Alexa+ is **[U]**. Test on your own device immediately.
2. **Alexa's response window is about eight seconds** [V], and progressive responses do not extend it [V]. A data fetch plus an LLM call can exceed that. Design the voice path with a hard timeout and a "full report sent to Telegram" fallback.
3. **Beta testing has prerequisites** (store listing fields, privacy answers, passing validation tests) [V]. Start the paperwork early; it is not a one-click step.

---

## 1. Telegram bot framework

### Versions

| Package | Latest | Published | Notes |
|---|---|---|---|
| `grammy` | 1.48.0 | 22 Nov 2026 | README badge: Bot API 10.5 [V] |
| `telegraf` | 4.16.3 | 29 Feb 2024 | README: Bot API 7.1; `canary` tag is 4.16.0-rc.2 [V] |
| `@grammyjs/runner` | 2.0.3 | Mar 2025 | concurrent long polling [V] |
| Telegram Bot API | 10.5 | 22 Nov 2026 | [V] |

grammY 1.48.0 was published on the same day as Bot API 10.5 and its README lists 10.5 as supported. Telegraf has had no release in about 33 months and is several major Bot API versions behind, so newer features (button styles, copy-text buttons) are missing from its types. **Use grammY.**

### Long polling vs webhook

- grammY's own guidance: "go for long polling" unless you have a specific reason for webhooks; switching later changes only a few lines [V].
- `bot.start()` processes updates **sequentially** [V]. One slow LLM call would block every other user. Use `run(bot)` from `@grammyjs/runner` for concurrent handling [V].
- You cannot use both: `getUpdates` does not work while a webhook is set [V]. Call `deleteWebhook()` before polling.
- Webhook facts, if you enable it [V]:
  - Telegram supports ports 443, 80, 88, 8443.
  - `setWebhook({ secret_token })` (1–256 chars, `A-Za-z0-9_-`) makes Telegram send `X-Telegram-Bot-Api-Secret-Token`; grammY checks it via the `secretToken` option of `webhookCallback`.
  - `webhookCallback` times out after 10 s by default and throws. If Telegram gets no timely response it re-sends the update, so a slow handler can process the same update repeatedly. Keep handlers fast or hand long work off.
- Long polling needs an always-on process. A host that sleeps on no inbound HTTP traffic will silently stop the bot [U, inference from how polling works].

### Buttons and links

Verified from `@grammyjs/types` 5.2.0 and `grammy` 1.48.0 type definitions:

- `callback_data` is **1–64 bytes**. Put a trade ID in it, never the trade itself.
- URL buttons accept **"HTTP or tg:// URL"** only. Custom schemes such as `phantom://` or `solana:` are not accepted, so wallet links must be `https://` universal links or your own HTTPS sign page. (The exact universal-link formats for Phantom/Solflare were not researched here: [U].)
- Button styles exist: `style: "danger" | "success" | "primary"`, exposed as `.danger()`, `.success()`, `.primary()` on `InlineKeyboard`. They apply to the most recently added button.
- `.copyText(label, text)` adds a copy-to-clipboard button (1–256 chars), handy for mint addresses.
- `.webApp(label, url)` opens a Mini App over HTTPS, an alternative home for the sign page.

### Deep links for `/start`

- Format: `https://t.me/<bot_username>?start=<payload>`; the bot receives `/start <payload>` [V].
- Payload: up to **64 characters** from `A-Z a-z 0-9 _ -`; Telegram recommends base64url for anything else [V].
- grammY exposes the payload as `ctx.match` [V].

### Sketch (type-checked)

```ts
// bot.ts
import { Bot, InlineKeyboard, webhookCallback } from "grammy";
import { redeemPairingCode } from "./store.js";

export const bot = new Bot(process.env.BOT_TOKEN!);

// t.me/<bot>?start=link_123456  ->  ctx.match === "link_123456"
bot.command("start", async (ctx) => {
  if (ctx.match.startsWith("link_")) return link(ctx.chat.id, ctx.match.slice(5), (t) => ctx.reply(t));
  await ctx.reply("Ask me about any Solana token, e.g. “is BONK safe?”");
});
bot.command("link", (ctx) => link(ctx.chat.id, ctx.match.trim(), (t) => ctx.reply(t)));

async function link(chatId: number, code: string, reply: (t: string) => Promise<unknown>) {
  await reply(redeemPairingCode(code, chatId) ? "Alexa linked to this chat." : "Code invalid or expired.");
}

// Trade approval: URL button opens the sign page, callback button cancels.
export async function sendTradeApproval(chatId: number, t: { id: string; summary: string; signUrl: string }) {
  const kb = new InlineKeyboard()
    .url("Review & sign", t.signUrl).success()
    .row()
    .text("Cancel", `cancel:${t.id}`).danger();
  await bot.api.sendMessage(chatId, `Trade request\n${t.summary}`, { reply_markup: kb });
}

bot.callbackQuery(/^cancel:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Cancelled" }); // always answer; it stops the spinner
  await ctx.editMessageText(`Trade ${ctx.match[1]} cancelled.`);
});

bot.on("message:text", async (ctx) => {
  await ctx.replyWithChatAction("typing");
  // parseIntent(ctx.message.text) -> answer
});
bot.catch((err) => console.error("bot error", err.error));

export const telegramWebhook = webhookCallback(bot, "express", {
  secretToken: process.env.TG_WEBHOOK_SECRET,
  timeoutMilliseconds: 9_000,
});
```

---

## 2. Alexa custom skill

### Packages

| Package | Latest | Last published | Notes |
|---|---|---|---|
| `ask-sdk-core` | 2.14.0 | Apr 2023 | peer: `ask-sdk-model` [V] |
| `ask-sdk-model` | 1.86.0 | Aug 2023 | request/response types [V] |
| `ask-sdk-express-adapter` | 2.14.0 | Apr 2023 | depends on `body-parser` ^1, `node-forge` [V] |
| `ask-sdk` | 2.14.0 | Apr 2023 | bundle with the DynamoDB adapter; not needed here [V] |
| `ask-cli` | 2.30.7 | Jan 2025 | Node >= 14 [V] |

The SDK has not been released since 2023, but it is not on Amazon's deprecated-features page and the repository carries no archive notice [V]. It worked locally on **Node 22.18 with Express 5.3.0** [V, ran it]. Amazon has said new developer tooling will focus on Alexa+ [V], so expect no further SDK updates.

### Where to host the skill code

| Option | Fit for this project |
|---|---|
| **Own HTTPS endpoint** | Best. One process serves Telegram and Alexa and shares the pairing store and trade logic. You must meet the certificate and signature rules below. |
| AWS Lambda | The Alexa default; Amazon handles request authenticity. But it splits the backend in two, or forces the Telegram bot into Lambda as well. More setup than it saves. |
| Alexa-hosted skill | Free and needs no AWS account, but code lives in Amazon's CodeCommit repo, the docs list the runtime as **Node.js 16.x** or Python 3.8 [V, the page may be stale], and it would only be a proxy to our backend. Limit of 75 hosted skills per account [V]. Use only as a fallback if the certificate setup blocks you. |

### Requirements for a self-hosted endpoint [V]

- Reachable from the internet over HTTPS on **port 443**.
- Certificate from an Amazon-trusted CA, with the endpoint's domain in the Subject Alternative Names. In the console's Endpoint section you declare one of three types (manifest values `Trusted`, `Wildcard`, `SelfSigned`):
  - trusted CA certificate for your own domain;
  - wildcard certificate (a subdomain of a domain with a CA-signed wildcard cert), which is the choice for `*.fly.dev`, `*.up.railway.app`, `*.ngrok-free.app` hosts [U: that these platform domains are accepted is standard practice but was not tested];
  - self-signed, allowed **for testing only**, and you upload the cert to the console.
- Verify every request and answer `400 Bad Request` on failure:
  - `SignatureCertChainUrl` must be `https`, host `s3.amazonaws.com`, path starting `/echo.api/`, port 443 if present.
  - The signing cert must be in date, list `echo-api.amazon.com` in its SANs, and chain to a trusted root.
  - `Signature-256` (base64) must match the SHA-256 of the **raw request body**.
  - `request.timestamp` must be within **150 seconds** of now.
- Verification is required for certification. The docs describe no development-time exemption, so keep it on in every deployed environment.

`ask-sdk-express-adapter` implements all of this. Confirmed from its source: header names `SignatureCertChainUrl` and `Signature-256`, host and SAN checks, 150 000 ms tolerance [V]. Constructor: `new ExpressAdapter(skill, verifySignature = true, verifyTimeStamp = true, verifiers = [])` [V].

**Body-parser trap** [V, reproduced locally]: the adapter needs the raw body. If any parser (`express.json()`) runs first, it responds `500 "Do not register any parsers before using the adapter"`. Mount `/alexa` before any global parser, and scope `express.json()` to the Telegram route.

Local test results with the sketch below: LaunchRequest and intents return 200 with verification off; an unsigned request with verification on returns `400 Missing Certificate for the skill request`; a request for a different skill ID is rejected by `withSkillId`.

### Limits that shape the design [V]

- About **8 seconds** to return the full response. Up to five progressive responses may be sent first, but they do not extend the window.
- `outputSpeech` max 8000 characters; whole response max 120 KB.
- `userId` is at `context.System.user.userId`. It is **reset when the user disables and re-enables the skill**, so a pairing is lost at that point.
- Because Alexa's interaction model already returns the intent and slots, the voice path needs **no LLM call for intent parsing**. Spend the time budget on data and one short answer-writing call.

### Free-form token names: custom slot vs `AMAZON.SearchQuery`

`AMAZON.SearchQuery` [V]:
- at most one per intent, and it **cannot be combined with another slot** in a sample utterance;
- every sample utterance needs a carrier phrase (it cannot be the whole utterance);
- so it cannot serve `BuyIntent` (amount + currency + token).

Custom slot types [V]:
- "A custom slot type is not the equivalent of an enumeration. Values outside the list are still returned if recognized by the spoken language understanding system."
- Synonyms and IDs resolve through entity resolution; check `resolutionsPerAuthority[].status.code` (`ER_SUCCESS_MATCH` vs `ER_SUCCESS_NO_MATCH`).

**Recommendation:** a `TOKEN` custom slot seeded with the top few hundred Solana tickers and spoken aliases ("dog wif hat" for WIF). Matched values give a canonical ID; unmatched values still arrive as raw text, which the backend fuzzy-matches or refuses. Add one `FreeFormIntent` with `AMAZON.SearchQuery` as a catch-all routed to the LLM.

- Recognition quality for odd memecoin names outside the list is **[U]**; expect misses and test with real speech.
- `Dialog.UpdateDynamicEntities` can add up to 100 values (including synonyms) at runtime, for example the user's holdings; they expire after 30 minutes [V]. Optional.
- `AMAZON.NUMBER` handles "fifty five" → 55 and "two point five" → 2.5 [V]. It does not understand "half a" [U]; use explicit numbers in prompts.

### Invocation name

"gecko guard" passes the published rules: two words, neither an article or preposition, no launch/connecting/wake words, lowercase letters only [V]. Distinctiveness and trademark conflicts are judged at certification, which is not needed for a hackathon [U].

One-shot phrasing supported by Alexa [V]: "Alexa, ask gecko guard *…*", "*…* from gecko guard", "*…* using gecko guard", and "Alexa, open gecko guard". Whether "Alexa, ask Gecko Guard is BONK safe" parses reliably without a connecting word is **[U]**; include samples starting with "if", "whether" and "about" as below.

### Interaction model (JSON is valid; every slot reference checked)

`skill-package/interactionModels/custom/en-US.json` (path is the ASK CLI convention [U]; the same JSON pastes into the console's JSON Editor):

```json
{
  "interactionModel": {
    "languageModel": {
      "invocationName": "gecko guard",
      "intents": [
        { "name": "AMAZON.CancelIntent", "samples": [] },
        { "name": "AMAZON.HelpIntent", "samples": [] },
        { "name": "AMAZON.StopIntent", "samples": [] },
        { "name": "AMAZON.NavigateHomeIntent", "samples": [] },
        { "name": "AMAZON.FallbackIntent", "samples": [] },
        { "name": "AMAZON.YesIntent", "samples": [] },
        { "name": "AMAZON.NoIntent", "samples": [] },
        {
          "name": "AskTokenIntent",
          "slots": [{ "name": "token", "type": "TOKEN" }],
          "samples": [
            "is {token} safe", "is {token} a scam", "is {token} a rug",
            "if {token} is safe", "whether {token} is safe",
            "check {token}", "about {token}", "tell me about {token}",
            "what do you think of {token}", "should i buy {token}"
          ]
        },
        {
          "name": "BuyIntent",
          "slots": [
            { "name": "amount", "type": "AMAZON.NUMBER" },
            { "name": "currency", "type": "CURRENCY" },
            { "name": "token", "type": "TOKEN" }
          ],
          "samples": [
            "buy {amount} {currency} of {token}",
            "buy {amount} {currency} worth of {token}",
            "to buy {amount} {currency} of {token}",
            "buy {token} with {amount} {currency}",
            "get me {amount} {currency} of {token}",
            "buy {token}", "buy some {token}"
          ]
        },
        {
          "name": "SellIntent",
          "slots": [
            { "name": "amount", "type": "AMAZON.NUMBER" },
            { "name": "portion", "type": "PORTION" },
            { "name": "token", "type": "TOKEN" }
          ],
          "samples": [
            "sell {amount} {token}", "sell {amount} percent of my {token}",
            "sell {portion} my {token}", "sell {portion} of my {token}",
            "to sell {portion} my {token}", "sell my {token}", "sell {token}"
          ]
        },
        {
          "name": "PortfolioIntent",
          "slots": [],
          "samples": [
            "what's in my wallet", "how is my portfolio", "how are my bags",
            "for my portfolio", "what do i hold", "my balance"
          ]
        },
        {
          "name": "PairIntent",
          "slots": [],
          "samples": [
            "link my phone", "to link my phone", "link my telegram",
            "pair my phone", "connect telegram", "give me a pairing code"
          ]
        },
        {
          "name": "FreeFormIntent",
          "slots": [{ "name": "query", "type": "AMAZON.SearchQuery" }],
          "samples": ["a question {query}", "explain {query}", "i want to know {query}", "look up {query}"]
        }
      ],
      "types": [
        {
          "name": "TOKEN",
          "values": [
            { "id": "BONK", "name": { "value": "bonk", "synonyms": ["bonk coin", "bonk token"] } },
            { "id": "WIF", "name": { "value": "wif", "synonyms": ["dogwifhat", "dog wif hat", "dog with hat"] } },
            { "id": "JUP", "name": { "value": "jupiter", "synonyms": ["jup"] } },
            { "id": "SOL", "name": { "value": "solana", "synonyms": ["sol"] } },
            { "id": "USDC", "name": { "value": "usdc", "synonyms": ["u. s. d. c.", "usd coin"] } }
          ]
        },
        {
          "name": "CURRENCY",
          "values": [
            { "id": "SOL", "name": { "value": "sol", "synonyms": ["solana"] } },
            { "id": "USDC", "name": { "value": "usdc", "synonyms": ["u. s. d. c.", "dollars", "dollar", "bucks"] } }
          ]
        },
        {
          "name": "PORTION",
          "values": [
            { "id": "ALL", "name": { "value": "all", "synonyms": ["all of", "everything", "the whole bag of"] } },
            { "id": "HALF", "name": { "value": "half", "synonyms": ["half of", "fifty percent of"] } }
          ]
        }
      ]
    }
  }
}
```

Notes:
- The model has not been built in the Alexa console; the build step may flag utterance conflicts, most likely around `FreeFormIntent`, whose greedy slot can steal utterances from other intents [U]. Drop that intent if it causes misroutes.
- Generate the `TOKEN` values from a token list at build time instead of hand-writing them.
- Copy the same file to other English locales (see section 4 on tester locales).

### Handler sketch (type-checked and run locally)

```ts
// alexa.ts
import * as Alexa from "ask-sdk-core";
import { ExpressAdapter } from "ask-sdk-express-adapter";
import { chatForAlexaUser, issuePairingCode } from "./store.js";
import { sendTradeApproval } from "./bot.js";

const isIntent = (h: Alexa.HandlerInput, name: string) =>
  Alexa.getRequestType(h.requestEnvelope) === "IntentRequest" && Alexa.getIntentName(h.requestEnvelope) === name;

/** Canonical value when entity resolution matched, else the raw spoken value. */
function resolveSlot(h: Alexa.HandlerInput, name: string): string | undefined {
  const slot = Alexa.getSlot(h.requestEnvelope, name);
  const match = slot?.resolutions?.resolutionsPerAuthority?.find((a) => a.status.code === "ER_SUCCESS_MATCH");
  return match?.values?.[0]?.value.name ?? slot?.value ?? undefined;
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

const AskToken: Alexa.RequestHandler = {
  canHandle: (h) => isIntent(h, "AskTokenIntent"),
  handle: async (h) => {
    const token = resolveSlot(h, "token");
    if (!token) return h.responseBuilder.speak("Which token?").reprompt("Which token?").getResponse();
    // Stay well inside Alexa's ~8 s window.
    const verdict = await withTimeout(checkToken(token), 5_500, `I'm still checking ${token}. I'll send the full report to Telegram.`);
    return h.responseBuilder.speak(verdict).getResponse();
  },
};

const Buy: Alexa.RequestHandler = {
  canHandle: (h) => isIntent(h, "BuyIntent"),
  handle: (h) => {
    const chatId = chatForAlexaUser(Alexa.getUserId(h.requestEnvelope));
    if (!chatId) return h.responseBuilder.speak("Link your phone first. Say: link my phone.").reprompt("Say link my phone.").getResponse();
    const amount = Number(Alexa.getSlotValue(h.requestEnvelope, "amount"));
    const currency = resolveSlot(h, "currency") ?? "SOL";
    const token = resolveSlot(h, "token");
    if (!token || !Number.isFinite(amount) || amount <= 0)
      return h.responseBuilder.speak("Tell me the amount and the token, like: buy one sol of bonk.").reprompt("What should I buy?").getResponse();
    // Voice never executes. Stash the order, read it back, wait for yes or no.
    h.attributesManager.setSessionAttributes({ pending: { side: "buy", amount, currency, token, chatId } });
    return h.responseBuilder
      .speak(`Buy ${amount} ${currency} worth of ${token}. Should I send this to your phone for approval?`)
      .reprompt("Say yes to send it to your phone, or no to cancel.")
      .getResponse();
  },
};

const Yes: Alexa.RequestHandler = {
  canHandle: (h) => isIntent(h, "AMAZON.YesIntent"),
  handle: async (h) => {
    const { pending } = h.attributesManager.getSessionAttributes() as { pending?: any };
    if (!pending) return h.responseBuilder.speak("There is nothing to confirm.").getResponse();
    h.attributesManager.setSessionAttributes({});
    await sendTradeApproval(pending.chatId, { id: crypto.randomUUID(), summary: "…", signUrl: "https://…" });
    return h.responseBuilder.speak("Sent. Review and sign it in Telegram. Nothing happens until you sign.").getResponse();
  },
};

// Also: Launch, Pair (section 3), Sell, Portfolio, No/Cancel/Stop, and a catch-all Fallback.

const skill = Alexa.SkillBuilders.custom()
  .withSkillId(process.env.ALEXA_SKILL_ID!) // rejects requests addressed to another skill
  .addRequestHandlers(AskToken, Buy, Yes /* , … */)
  .addErrorHandlers({
    canHandle: () => true,
    handle: (h, e) => (console.error(e), h.responseBuilder.speak("Sorry, something went wrong.").getResponse()),
  })
  .create();

const verify = process.env.ALEXA_VERIFY !== "false"; // disable only for local curl tests
export const alexaHandlers = new ExpressAdapter(skill, verify, verify).getRequestHandlers();

declare function checkToken(token: string): Promise<string>;
```

```ts
// server.ts
import express from "express";
import { run } from "@grammyjs/runner";
import { alexaHandlers } from "./alexa.js";
import { bot, telegramWebhook } from "./bot.js";

const app = express();
app.post("/alexa", alexaHandlers);                 // no body parser in front of this
app.get("/healthz", (_req, res) => { res.send("ok"); });

const PUBLIC_URL = process.env.PUBLIC_URL;
if (process.env.BOT_MODE === "webhook" && PUBLIC_URL) {
  app.post("/telegram", express.json(), telegramWebhook);
  await bot.api.setWebhook(`${PUBLIC_URL}/telegram`, { secret_token: process.env.TG_WEBHOOK_SECRET });
} else {
  await bot.api.deleteWebhook();
  const runner = run(bot);                         // concurrent long polling
  process.once("SIGTERM", () => void runner.stop());
}
app.listen(Number(process.env.PORT ?? 3000));
```

### Voice-safe confirmation

Anyone within earshot can talk to the speaker, so voice must never be an authority to move funds.

1. **Propose by voice, sign on the phone.** The Alexa handler only creates a pending proposal and sends a Telegram message; the wallet signature is the approval.
2. **Read back resolved values**, not raw speech: canonical ticker, amount and currency. If the token did not resolve (`ER_SUCCESS_NO_MATCH`), do not guess; send candidates to Telegram.
3. **Explicit yes/no** before anything is sent, using `AMAZON.YesIntent` / `AMAZON.NoIntent` and session attributes as above. This needs no dialog model.
   - Alternative: a dialog model with `confirmationRequired: true` on the intent makes Alexa ask for you and returns `confirmationStatus` `CONFIRMED` or `DENIED` [V]. It reads back the raw slot values, which is why the manual version is preferred here.
4. **Require a linked account** for Buy/Sell/Portfolio; unlinked users only get public token checks.
5. **The Telegram message is the source of truth**: show mint address, amount, slippage and expiry; make the sign link single-use and short-lived.
6. Cap proposal size and rate-limit proposals per linked user.

### Console vs ASK CLI

- **Developer console**: fastest for a first skill. Create a Custom skill with "Provision your own" hosting, paste the interaction-model JSON, set the HTTPS endpoint and certificate type, build, then use the Test tab. The exact console labels were not re-checked [U].
- **ASK CLI** (`npm i -g ask-cli`, then `ask configure`): keeps the manifest and model in the repo [V].
  - An AWS account is needed only for Lambda hosting; a self-hosted endpoint does not need one [V].
  - `ask deploy --target skill-metadata` pushes only the `skill-package` directory (manifest + model) [V].
  - `ask dialog --locale en-US` gives a text conversation with the development-stage skill from the terminal [V].
  - Manifest endpoint block [V]:
    ```json
    { "manifest": { "apis": { "custom": { "endpoint": {
      "uri": "https://gecko-guard.fly.dev/alexa", "sslCertificateType": "Wildcard" } } } } }
    ```
- Suggested split: build in the console in the first hour, then export the model JSON into the repo so judges can see it.

---

## 3. Linking an Alexa user to a Telegram chat

### Option A: Alexa account linking (OAuth 2.0)

What Amazon requires [V]: your own OAuth 2.0 authorization server with a mobile-friendly login page on HTTPS port 443, an authorization-code grant with PKCE, a token endpoint that answers within 4.5 seconds, access tokens valid for at least an hour, refresh-token handling, and the Alexa redirect URLs registered. The user links from the Alexa app, and the token then arrives in each request at `context.System.user.accessToken`.

That is a full OAuth provider to build and secure, for a link that the pairing code achieves in about forty lines.

### Option B (recommended): one-time pairing code, Alexa speaks and Telegram receives

Flow:
1. User: "Alexa, ask Gecko Guard to link my phone."
2. Backend generates a 6-digit code bound to the Alexa `userId`, valid 10 minutes, single use.
3. Alexa speaks it digit by digit (twice) and also puts it on a card in the Alexa app.
4. User sends `/link 123456` to the bot. The backend stores `alexaUserId → telegramChatId`.
5. The wallet is already attached to the Telegram chat, so Alexa now reaches it only through Telegram.

Why this direction: the code is typed, not spoken back, so there is no speech-recognition error on digits, and the Telegram side is already authenticated by Telegram.

Security notes:
- Use `crypto.randomInt`, delete the code the first time it is redeemed, expire after 10 minutes, and rate-limit `/link` attempts per chat (for example five per hour) so the 10^6 space cannot be searched.
- Someone who overhears the code could link *their* Telegram to *your* speaker. The result is that your voice requests land in their chat against their wallet; your funds are not exposed. Tell the user in Telegram when a link is made and offer `/unlink`.
- A pairing gives Alexa no signing power. Every trade still needs a wallet signature on the phone.
- Re-pairing is needed after the user disables and re-enables the skill, because `userId` changes [V].

```ts
// store.ts (in-memory stand-in; use SQLite or Redis in the real thing)
import { randomInt } from "node:crypto";

const codes = new Map<string, { alexaUserId: string; expires: number }>();
const links = new Map<string, number>(); // alexaUserId -> Telegram chat id

export function issuePairingCode(alexaUserId: string): string {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  codes.set(code, { alexaUserId, expires: Date.now() + 10 * 60_000 });
  return code;
}
export function redeemPairingCode(code: string, chatId: number): boolean {
  const hit = codes.get(code);
  codes.delete(code); // single use
  if (!hit || hit.expires < Date.now()) return false;
  links.set(hit.alexaUserId, chatId);
  return true;
}
export const chatForAlexaUser = (id: string) => links.get(id);
```

```ts
// alexa.ts
const Pair: Alexa.RequestHandler = {
  canHandle: (h) => isIntent(h, "PairIntent"),
  handle: (h) => {
    const code = issuePairingCode(Alexa.getUserId(h.requestEnvelope));
    const spoken = `<say-as interpret-as="digits">${code}</say-as>`;
    return h.responseBuilder
      .speak(`Open the Gecko Guard bot in Telegram and send: slash link, then ${spoken}. Again: ${spoken}. It expires in ten minutes.`)
      .withSimpleCard("Gecko Guard pairing code", `Send /link ${code} to the Gecko Guard Telegram bot.`)
      .getResponse();
  },
};
```

Running this handler locally returned the expected SSML and Simple card [V].

The `/start` deep link (`t.me/<bot>?start=link_123456`) is handled by the same code path and is useful on a web page or QR code. Whether links inside an Alexa app card are tappable is **[U]**; assume they are not and keep the spoken code.

---

## 4. How judges can test the Alexa skill without certification

| Route | Who can use it | Effort for the judge |
|---|---|---|
| Development stage | Only the developer's own Amazon account [U, not stated on the page but long-standing behaviour] | Not available to judges |
| Developer console simulator | Only the developer account | Not available to judges |
| **Beta test** | Up to 500 invited Amazon accounts [V] | Tap a link on their phone, accept terms, speak to Alexa |
| Demo video | Everyone | None |

### Development stage and simulator [V]

- On the console's **Test** tab, set the dropdown to **Development**.
- The Alexa Simulator accepts typed text or voice and shows the request and response JSON.
- "The Alexa app shows published skills, as well as your own skills under development", and any Echo device registered to the developer's Amazon account can invoke the skill.
- The Alexa app is available on Fire OS, Android, iOS and the web.
- `ask dialog` offers the same from a terminal.

These are for your own testing and for recording the demo. Sharing developer-account credentials with judges is not advisable.

### Beta test [V]

Limits and rules:
- Up to **500 testers**; the beta runs for at most **90 days** and cannot be extended.
- No certification is needed, but the skill must pass all tests on **Certification > Validation** and have the required fields on the **Skill Preview** and **Privacy & Compliance** pages filled in.
- "Amazon no longer sends emails to testers on your behalf": you copy the beta link and send it yourself.
- The tester's email must be the one on their Alexa account, they must open the link **on a mobile device**, sign in, and accept the beta terms.
- The skill must be available in the tester's region and locale, or they cannot use it.
- A tester who has not enrolled within 30 days is removed.

Steps:
1. Fill in Distribution > Skill Preview (name, descriptions, example phrases, icons) and Privacy & Compliance.
2. Run Certification > Validation and fix failures.
3. Distribution > Availability > expand **Beta Test** > **Start Test**.
4. Add tester emails under Manage link access, click Add.
5. Copy the link under Share link and send it to the judges.

Practical points:
- You need each judge's **Amazon account email**. Ask for it in the submission notes, and invite the organisers' address if one is published.
- Add every English locale you can (en-US, en-GB, en-IN, en-AU, en-CA) with the same model, and make the skill available in all countries, so a judge's account locale does not block them.
- Whether the Alexa app on a phone alone (no Echo device) is enough for a beta tester: the beta page lists "an Alexa device" as a requirement [V]; the app working as that device is **[U]**.
- Alexa+ accounts: see risk 1 in section 0 **[U]**.

### What to put in the submission

1. Telegram bot link as the primary, zero-setup test path.
2. A 60 to 90 second video of the Alexa flow: ask about a token, request a buy, show the Telegram approval arriving.
3. "Want to try the voice skill? Send us your Amazon email for a beta invite", plus the list of supported locales.
4. Optional: a `/voice <utterance>` command in the bot that runs the same handler the Alexa intents call, so judges can see parity without an Amazon account.

---

## 5. Running and hosting

### What a judge can and cannot run locally

- **Telegram bot: yes, with one command and no tunnel.** Long polling needs only outbound internet. The judge supplies their own bot token (from BotFather) and API keys in `.env`.
- **Alexa: effectively no.** A skill has one endpoint URL set in *our* developer console. A judge running the code locally would need their own Amazon developer account, their own skill, and a tunnel. Document it, but point judges at the hosted instance.

### docker compose (file validated with `docker compose config`; containers not built or started)

```yaml
services:
  app:
    build: .
    env_file: .env
    ports: ["3000:3000"]
    restart: unless-stopped

  # Only needed to expose /alexa (and /telegram in webhook mode) from a laptop.
  tunnel:
    image: ngrok/ngrok:latest
    profiles: ["tunnel"]
    environment:
      NGROK_AUTHTOKEN: ${NGROK_AUTHTOKEN:-}
    command: ["http", "--url", "${NGROK_DOMAIN:-example.ngrok-free.app}", "app:3000"]
    depends_on: [app]

  # No-account alternative; the URL changes on every start.
  quicktunnel:
    image: cloudflare/cloudflared:latest
    profiles: ["quicktunnel"]
    command: ["tunnel", "--no-autoupdate", "--url", "http://app:3000"]
    depends_on: [app]
```

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production PORT=3000
CMD ["node", "dist/server.js"]
```

- Judge path: `cp .env.example .env`, fill in keys, `docker compose up`.
- Our Alexa development path: `docker compose --profile tunnel up`, then set the skill endpoint to `https://<name>.ngrok-free.app/alexa` with the wildcard certificate option.
- The Dockerfile and the image arguments (`ngrok http --url`, `cloudflared tunnel --url`) follow the vendors' documented commands [V] but this exact compose setup was not run [U]. The ngrok docs show `host:port` upstreams; reaching the sibling service as `app:3000` is standard compose networking [U].

### Tunnels

| | ngrok free | Cloudflare quick tunnel |
|---|---|---|
| Account | required | none [V] |
| URL | one stable `*.ngrok-free.app` dev domain [V] | new `*.trycloudflare.com` URL each run [V] |
| Limits | 20 000 HTTP requests and 1 GB out per month, 3 endpoints [V] | 200 in-flight requests, no SSE, no uptime guarantee [V] |
| Webhooks | browser warning page applies only to browser GETs; webhooks and API calls are unaffected [V] | fine |
| Alexa | stable URL means the console endpoint is set once | endpoint must be re-entered after every restart |

Use ngrok's stable domain for Alexa development. Acceptance of both tunnel domains under Alexa's wildcard-certificate option is **[U]**.

### Hosting

Both front-ends need a process that is always up: Alexa must answer within about 8 seconds, and long polling stops if the process sleeps.

| Host | Cost | Notes |
|---|---|---|
| **Fly.io** | shared-cpu-1x 256 MB is **$2.19/month** running continuously; shared IPv4 free; new accounts get $1 credit without a card and $5 of usage a month once a card is added [V] | HTTPS on 443 at `<app>.fly.dev`. Set auto-stop off. Whether 256 MB is enough for this app is [U]; 512 MB is the safe choice. |
| **Railway** | Free plan: $5 of usage a month, no card, 0.5 GB RAM, aimed at apps that can sleep. Hobby: **$5/month** including $5 of usage [V] | Simplest deploy from a GitHub repo. Use Hobby so the service does not sleep [U on exact sleep behaviour]. |
| Render free | $0 | **Avoid**: spins down after 15 minutes without inbound traffic and takes about a minute to wake [V]. That breaks both Alexa's window and long polling. Paid instance price not checked [U]. |
| AWS Lambda | pay per request | Natural for Alexa alone, awkward for a shared long-lived bot process. Not recommended for this deadline. |

`fly.toml` essentials (option names and allowed values verified against Fly's configuration reference; not deployed):

```toml
[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = "off"   # "off" | "stop" | "suspend"
  auto_start_machines = false  # Fly advises enabling both or disabling both
  min_machines_running = 1

[[vm]]
  size = "shared-cpu-1x"
  memory = "512mb"
```

Secrets go in with `fly secrets set BOT_TOKEN=… ANTHROPIC_API_KEY=… ALEXA_SKILL_ID=…`.

---

## 6. Claude models and intent parsing

### Current models [V, platform.claude.com models overview, fetched today]

| Model | API ID | Input / output per MTok | Comparative latency | Default effort |
|---|---|---|---|---|
| Claude Fable 5.2 | `claude-fable-5-2` | $8 / $40 | Moderate | high |
| **Claude Opus 5.5** | `claude-opus-5-5` | $4 / $20 | Moderate | medium |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | $2 / $10 | Fast | high |
| Claude Haiku 5.5 | `claude-haiku-5-5` | from $0.10 / $0.50 | Fastest | medium |

- All four: 1M context, 128K max output, tool use, vision. IDs are dateless pinned snapshots; do not append a date suffix.
- Anthropic's guidance: "start with Claude Opus 5.5 for most workloads". The sketches use `claude-opus-5-5`.
- The same page describes Haiku 5.5 as "for high-volume, latency-sensitive tasks such as classification, extraction, and routing". Given Alexa's 8-second window, model choice for the voice path is a decision for the team; no latency was measured here [U]. Keep the model in an env var and measure p95 before the demo.

### SDK

- `@anthropic-ai/sdk` **1.17.0**, published 3 Dec 2026; peer dependency `zod ^3.25.0 || ^4.0.0` (zod 4.6.7 is current) [V].
- Structured outputs are stable (no beta header) and supported on all current models [V].

### API behaviours that differ from older examples

Source for this list: Anthropic's Claude API reference bundled with Claude Code (cached 3 Nov 2026), cross-checked against the installed SDK types. These points were not re-fetched from the live docs today, except the structured-outputs schema rules.

- **Forcing a tool is rejected** on Opus 5.5, Sonnet 5.5 and Fable 5.x: `tool_choice: {type: "any"}` or `{type: "tool"}` returns 400. The old "force one tool to get JSON" intent-parsing trick no longer works. Use structured outputs, or `tool_choice` auto with `strict: true` and handle the no-call case.
- **Thinking cannot be turned off** on Opus 5.5; `budget_tokens` and `thinking: {type: "disabled"}` return 400. Control depth and speed with `output_config: { effort: "low" }`.
- `temperature`, `top_p`, `top_k` are rejected on Opus 5.5. Assistant-message prefill is rejected.
- `strict: true` goes on the tool definition; schemas need `additionalProperties: false` and every property in `required`. Numeric and string-length constraints are not supported in schemas.
- Check `stop_reason` before reading content; `"refusal"` is a normal HTTP 200 outcome.
- Leave headroom in `max_tokens` (1024 or more even for tiny outputs), since thinking shares the output budget [U].

### A. Intent parsing with structured outputs (type-checked)

One call, schema-guaranteed JSON, no tool loop. This is the simplest fit for Telegram free text.

```ts
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

const client = new Anthropic(); // reads ANTHROPIC_API_KEY
const MODEL = process.env.CLAUDE_MODEL ?? "claude-opus-5-5";

const Intent = z.object({
  intent: z.enum(["ask_token", "buy", "sell", "portfolio", "link", "help", "other"]),
  token: z.string().nullable().describe("Ticker or name as the user said it, e.g. BONK"),
  amount: z.number().nullable(),
  amount_unit: z.enum(["SOL", "USDC", "USD", "PERCENT", "TOKEN"]).nullable(),
});
export type Intent = z.infer<typeof Intent>;

export async function parseIntent(text: string): Promise<Intent> {
  const res = await client.messages.parse(
    {
      model: MODEL,
      max_tokens: 1024,
      output_config: { effort: "low", format: zodOutputFormat(Intent) },
      system: "Classify the user's message for a Solana token-safety and trading assistant. Never invent a token or an amount; use null when absent.",
      messages: [{ role: "user", content: text }],
    },
    { timeout: 8_000, maxRetries: 1 }, // TypeScript SDK timeouts are in milliseconds
  );
  if (res.stop_reason === "refusal" || !res.parsed_output)
    return { intent: "other", token: null, amount: null, amount_unit: null };
  return res.parsed_output;
}
```

Anthropic's API reference (same bundled source as above) recommends opting in to server-side refusal fallbacks for Opus 5.5 code. It is a beta, so it moves the call to `client.beta.messages` (this variant also type-checks):

```ts
const res = await client.beta.messages.parse({
  model: "claude-opus-5-5",
  max_tokens: 1024,
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default",
  output_config: { effort: "low", format: zodOutputFormat(Intent) },
  messages: [{ role: "user", content: text }],
});
```

For a classifier that already maps a refusal to `"other"`, the stable call above is enough; the fallback matters more for the answer-writing call. Haiku 5.5 has no server-side fallback, so remove those two lines if the model is switched [U on the exact error].

### B. Tool use: Claude picks the tool, the SDK runs the loop (type-checked)

Use this when the model should fetch data and then write the plain-English answer.

```ts
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";

const getTokenSafety = betaZodTool({
  name: "get_token_safety",
  description: "Look up safety signals (liquidity, holders, mint/freeze authority, age) for a Solana token by ticker, name or mint address. Call this before saying anything about a token's safety.",
  inputSchema: z.object({ token: z.string() }),
  strict: true,
  run: async ({ token }) => JSON.stringify(await fetchSafety(token)),
});

const proposeTrade = betaZodTool({
  name: "propose_trade",
  description: "Create a trade proposal the user must approve and sign on their phone. This never executes a trade. Call it when the user asks to buy or sell.",
  inputSchema: z.object({
    side: z.enum(["buy", "sell"]),
    token: z.string(),
    amount: z.number(),
    amount_unit: z.enum(["SOL", "USDC", "USD", "PERCENT", "TOKEN"]),
  }),
  strict: true,
  run: async (input) => JSON.stringify(await createProposal(input)),
});

export async function answer(text: string): Promise<string> {
  const final = await client.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 2048,
    max_iterations: 4,
    output_config: { effort: "low" },
    system: "You are Gecko Guard. Answer in two or three plain sentences a non-expert can follow. Only state facts returned by tools.",
    tools: [getTokenSafety, proposeTrade],
    messages: [{ role: "user", content: text }],
  });
  if (final.stop_reason === "refusal") return "Sorry, I can't help with that one.";
  return final.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
}
```

The tool runner is a beta helper in the TypeScript SDK [V]. `propose_trade` only creates a proposal, so the model never holds signing authority; the Telegram sign link remains the approval.

### C. Tool call as the parsed intent, without the runner (type-checked)

The closest replacement for the old forced-tool pattern.

```ts
const tools: Anthropic.Tool[] = [{
  name: "route_intent",
  description: "Record what the user wants. Call exactly once for every message.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      intent: { type: "string", enum: ["ask_token", "buy", "sell", "portfolio", "other"] },
      token: { type: ["string", "null"] },
      amount: { type: ["number", "null"] },
    },
    required: ["intent", "token", "amount"],
    additionalProperties: false,
  },
}];

const res = await client.messages.create({
  model: "claude-opus-5-5",
  max_tokens: 1024,
  output_config: { effort: "low" },
  system: "Always call route_intent exactly once.",
  tools, // tool_choice stays "auto"; forcing a tool returns 400 on this model
  messages: [{ role: "user", content: text }],
});
const call = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
// call may be undefined: auto does not guarantee a tool call, so fall back to "other"
```

Prefer A over C: A guarantees the output shape, C does not guarantee a call.

### Where the LLM sits in each path

- **Telegram text**: `parseIntent` (A) then deterministic handlers, or `answer` (B) end to end. Run handlers concurrently (`@grammyjs/runner`) and show a typing indicator.
- **Alexa**: intent and slots come from Alexa's own model. Call Claude once, at most, to phrase the verdict, under a hard timeout of about 5.5 seconds with a templated fallback. Send the long version to Telegram.

---

## 7. Open items to verify by doing

1. Invoke the development skill from the actual test device and account; confirm behaviour on an Alexa+ account if one is available.
2. Confirm the console accepts the deployed host under the wildcard-certificate option and that signed requests pass verification end to end.
3. Build the interaction model in the console and resolve any utterance conflicts; test recognition of five or six memecoin names by voice.
4. Measure p95 latency of the Alexa path with the chosen Claude model and effort.
5. Complete the beta-test prerequisites and send a test invite to a second Amazon account.
6. Run `docker compose up` on a clean machine.

---

## Sources

Telegram and grammY
- https://core.telegram.org/bots/api (Bot API 10.5, `setWebhook`, `getUpdates`)
- https://core.telegram.org/bots/features#deep-linking
- https://grammy.dev/guide/deployment-types
- https://grammy.dev/plugins/keyboard
- https://grammy.dev/ref/core/inlinekeyboard
- https://grammy.dev/ref/core/webhookoptions
- https://grammy.dev/guide/commands
- https://grammy.dev/plugins/runner
- https://github.com/grammyjs/grammY and https://github.com/telegraf/telegraf
- npm registry: `grammy`, `telegraf`, `@grammyjs/runner`, `@grammyjs/types`

Alexa
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-a-web-service.html
- https://developer.amazon.com/en-US/docs/alexa/alexa-skills-kit-sdk-for-nodejs/host-web-service.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/skills-beta-testing-for-alexa-skills.html
- https://developer.amazon.com/en-US/docs/alexa/devconsole/test-your-skill.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/test-and-debug-a-custom-skill.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/slot-type-reference.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/create-and-edit-custom-slot-types.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/use-dynamic-entities-for-customized-interactions.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/dialog-interface-reference.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/request-and-response-json-reference.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/send-the-user-a-progressive-response.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/choose-the-invocation-name-for-a-custom-skill.html
- https://developer.amazon.com/en-US/docs/alexa/custom-skills/understanding-custom-skills.html
- https://developer.amazon.com/en-US/docs/alexa/smapi/interaction-model-schema.html
- https://developer.amazon.com/en-US/docs/alexa/smapi/skill-manifest.html
- https://developer.amazon.com/en-US/docs/alexa/smapi/quick-start-alexa-skills-kit-command-line-interface.html
- https://developer.amazon.com/en-US/docs/alexa/smapi/ask-cli-command-reference.html
- https://developer.amazon.com/en-US/docs/alexa/account-linking/account-linking-concepts.html
- https://developer.amazon.com/en-US/docs/alexa/account-linking/requirements-account-linking.html
- https://developer.amazon.com/en-US/docs/alexa/hosted-skills/build-a-skill-end-to-end-using-an-alexa-hosted-skill.html
- https://developer.amazon.com/en-US/docs/alexa/hosted-skills/usage-limits.html
- https://developer.amazon.com/en-US/docs/alexa/ask-overviews/deprecated-features.html
- https://developer.amazon.com/en-US/blogs/alexa/alexa-skills-kit/2025/02/new-alexa-announce-blog
- https://developer.amazon.com/docs/alexaplus/home
- npm registry and installed source: `ask-sdk-core`, `ask-sdk-model`, `ask-sdk-express-adapter`, `ask-cli`

Hosting and tunnels
- https://docs.fly.io/about/pricing and https://docs.fly.io/reference/configuration
- https://docs.railway.com/reference/pricing/plans
- https://render.com/docs/free
- https://ngrok.com/docs/pricing-limits/free-plan-limits/ and https://ngrok.com/docs/using-ngrok-with/docker/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/

Claude
- https://platform.claude.com/docs/en/about-claude/models/overview
- https://platform.claude.com/docs/en/build-with-claude/structured-outputs
- npm registry and installed types: `@anthropic-ai/sdk` 1.17.0
