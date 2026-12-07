# Alexa skill setup

How to get "Alexa, open Gecko Guard" working on your own Echo or Alexa app, how to let judges try it, and how to host it.

The skill is a voice front-end on the same process as the Telegram bot. Alexa sends each request to `POST /alexa` on that process, so the process needs a public HTTPS address. Everything else (token lookup, verdict, Telegram delivery) is the code the bot already uses.

**What has and has not been tried.** The handlers, the HTTP endpoint, signature rejection and the interaction-model checks are covered by tests. The skill has been run in the developer console's Alexa Simulator through a tunnel, against the live Coingecko API: opening it, asking about a token, getting a pairing code and linking with `/link` in Telegram all worked. That run is what led to the conversation behaviour described under [Talking to Gecko Guard](#talking-to-gecko-guard) (staying open after the code, "what's the code", "send the report to my telegram"); those changes are tested but have **not** been re-run in the console yet, and neither have a real device or Fly.io. The free-form questions under [Asking questions](#asking-questions) are newer still: the handlers were run against the live Claude and Coingecko APIs with hand-built requests, but the catch-all intents have **not** been built or spoken to in the console, so how Alexa splits real speech between them and the token intents is untested. The token names in the model are now generated from the Coingecko API, and today's trending tokens are sent to Alexa as dynamic entities (see [Token names](#token-names)): the generator and the directive were run once against the live API on 5 Dec 2026 and are covered by tests, but the regenerated model has **not** been built in the console and the directive has **not** been sent to the real Alexa service yet. On 7 Dec 2026 the skill was run in the console's simulator against a copy hosted on Render, with a Hub device profile: opening it, a token check and "what's trending on Solana" all answered, and the cards under [On a screen](#on-a-screen) were drawn. The example token read from the API (see [Token names](#token-names)) is newer than that run and is covered by tests only. Console labels in Part 3 marked *(verified)* were read from Amazon's documentation on 4 Dec 2026; the others are from memory and may be worded slightly differently on screen.

## What you need

| Thing | Notes |
|---|---|
| `.env` with `COINGECKO_API_KEY` and `TELEGRAM_BOT_TOKEN` | The same file the Telegram bot uses. Without the Coingecko key Alexa can greet you but cannot check a token. Without the Telegram token the app does not start. |
| An Amazon developer account | Free, at <https://developer.amazon.com/alexa/console/ask>. **Sign in with the same Amazon account your Echo or Alexa app uses**, or the skill will not appear on your device. |
| A tunnel (`cloudflared` or `ngrok`) or a host (Render, Fly.io) | Alexa only calls public HTTPS URLs on port 443. |

## Part 1: run the backend

```bash
pnpm install
pnpm dev
```

Wait for both of these log lines:

```
HTTP server listening on port 3000 (POST /alexa, GET /healthz)
Bot @your_bot is running (long polling). Press Ctrl+C to stop.
```

Check it from a second terminal:

```bash
curl http://localhost:3000/healthz          # {"ok":true}
```

`ALEXA_SKILL_ID is not set` in the log is expected at this point. You fill it in at Part 4.

## Part 2: give it a public HTTPS address

See which tunnel you have:

```bash
command -v cloudflared ngrok
```

### Option A (default): Cloudflare quick tunnel, no account

Install `cloudflared` if the command above did not list it (macOS: `brew install cloudflared`). Then, with `pnpm dev` still running:

```bash
cloudflared tunnel --url http://localhost:3000
```

It prints a box containing a URL like `https://random-words-here.trycloudflare.com`. Leave it running and check the URL from another terminal:

```bash
curl https://random-words-here.trycloudflare.com/healthz     # {"ok":true}
```

The URL is new every time you start `cloudflared`. After a restart you must paste the new one into the console (Part 3, step 9).

### Option B: ngrok, if you already use it

```bash
ngrok http 3000
```

Use the `https://….ngrok-free.app` address it shows under **Forwarding**. A free ngrok account keeps the same address between runs, which saves re-entering it. It needs an ngrok account and `ngrok config add-authtoken …` once.

### Then

Put the address in `.env` so the log shows the exact endpoint to paste:

```
PUBLIC_BASE_URL=https://random-words-here.trycloudflare.com
```

Your skill endpoint is that address plus `/alexa`.

Whether Alexa accepts `*.trycloudflare.com` and `*.ngrok-free.app` certificates under the wildcard option is expected (both are issued by public certificate authorities) but has not been confirmed for this project. If the Test tab reports an SSL problem with one, try the other, or deploy to Fly.io (Part 7).

## Part 3: create the skill in the Alexa developer console

1. Open <https://developer.amazon.com/alexa/console/ask> and sign in. On the **Skills** tab click **Create Skill** *(verified)*.
2. **Name, Locale** page *(verified)*: under "1. Name your Skill" type `Gecko Guard`. Under "2. Choose a primary locale" pick the language your Echo or Alexa app is set to: **English (IN)** if it is set to English (India), otherwise **English (US)**. Click **Next**.
3. **Experience, Model, Hosting service** page *(verified)*:
   - "1. Choose a type of experience": **Other**.
   - "2. Choose a model": **Custom**.
   - "3. Hosting services": **Provision your own**.
   - Click **Next**.
4. **Templates** page *(verified)*: choose **Start from Scratch** (that label is from memory), click **Next**.
5. **Review** page *(verified)*: click **Create Skill** and wait until the build page opens.
6. Add the second English locale so the skill works whichever of the two your device uses: open the language drop-down at the top left of the **Build** tab, choose **Language settings**, add **English (US)** or **English (IN)** (whichever you did not pick in step 2), and **Save**.
7. Load the interaction model. In the left menu open **Interaction Model**, then **JSON Editor** *(verified: "CUSTOM > JSON Editor" in Amazon's docs)*.
   - Delete everything in the editor.
   - Paste the whole of [`alexa/skill-package/interactionModels/custom/en-US.json`](../alexa/skill-package/interactionModels/custom/en-US.json) (or drag the file onto the editor).
   - Click **Save**, then **Build skill** (older screens call it **Build Model**).
   - Switch the language drop-down to the other locale and repeat with [`en-IN.json`](../alexa/skill-package/interactionModels/custom/en-IN.json). The two files are identical.
   - Wait for the "build successful" notice for each. If the build reports an utterance conflict it is a warning, not an error, and the model now has many of them by design: the question intents (`what {query}`, `is {query}` and so on, see [Asking questions](#asking-questions)) overlap with phrases such as `is {token} safe`. The skill sorts those out itself. If the build reports an error on the sample `{token}`, delete that one sample from `AskTokenIntent` and build again.
   - **Do this again whenever the model files change** (new phrases, or after `pnpm alexa:sync-tokens` has refreshed the token names, see [Token names](#token-names)). The console keeps its own copy: until you paste the new JSON and click **Build skill** for each locale, Alexa only understands the old phrases, however up to date the backend is.
8. Check the invocation name: left menu **Invocations**, then **Skill Invocation Name**. It should read `gecko guard`.
9. Set the endpoint. Left menu **Endpoint**:
   - Service Endpoint Type: **HTTPS**.
   - **Default Region**: paste your address with `/alexa` on the end, for example `https://random-words-here.trycloudflare.com/alexa`.
   - In the certificate drop-down beside it choose **"My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority"** *(verified wording)*. This is the right choice for `trycloudflare.com`, `ngrok-free.app` and `fly.dev` addresses.
   - Click **Save** (the button may read **Save Endpoints**).
10. Copy the skill ID. It is shown on the Endpoint page as **Your Skill ID**, and on the skills list under the skill's name (**Copy Skill ID**). It looks like `amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`.
11. Turn on the screen cards. Left menu **Interfaces**: switch on **Alexa Presentation Language**, click **Save Interfaces**, then **Build skill** again. Without this a device with a screen never tells the skill it has one, and no card is sent (see [On a screen](#on-a-screen)).

## Part 4: tell the backend which skill it serves

Add the ID to `.env` and restart `pnpm dev`:

```
ALEXA_SKILL_ID=amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

From then on the endpoint refuses requests addressed to any other skill. Leave `ALEXA_VERIFY_SIGNATURE` alone (it defaults to `true`): every request is checked for Alexa's signature and a fresh timestamp.

## Part 5: test it

### In the console

1. Open the **Test** tab.
2. Set the drop-down next to **"Test is disabled for this skill"** to **Development** *(verified)*. It then reads "Skill testing is enabled in: Development".
3. In the **Alexa Simulator**, type (or hold the microphone and say) each line and press Enter:

| Say | Expect |
|---|---|
| `open gecko guard` | "Welcome to Gecko Guard. Ask me about any Solana token…" |
| `is bonk safe` | A verdict such as "… Bonk looks medium risk. Main concerns: …", a hint to link Telegram, then "Anything else?" |
| `what do you think about grass token` | The same kind of verdict for Grass. "tell me about grass", "how is grass doing", "check grass", "is grass a scam", "should i buy grass" and plain `grass token` all work. |
| `what's trending on solana` | A short spoken answer naming a few trending tokens and saying that trending is not the same as safe. Needs `ANTHROPIC_API_KEY` in `.env`; without it the skill says it can only check tokens. |
| `how has jupiter done this week` | The week's change in a sentence or two, with numbers said as words ("down about 10 percent"). |
| `what is a rug pull` | A plain explanation in about 40 words. No data lookup. |
| `say that again` | The last answer, word for word. |
| `find the top 3 Solana AI tokens`, `biggest movers on Solana` | The coins in order, each with its picture, a figure and the 24h change. |
| `tell me about <name>`, `compare <a> and <b>` | One token checked: its verdict card. Several: each with its rating, side by side. A name several tokens share and none was checked: the look-alikes, most established first. |
| `how has <token> done this week` | The price now with its change, the high and the low as tiles. |
| any other question | The question as the heading and the answer as text, so the screen never keeps showing the card before. |
| `link my telegram` | A six-digit code, read twice. The same code is in the JSON output and on a card in the Alexa app. The session stays open. |
| `what's the code` | The **same** code again, with the minutes it has left. A new code is only issued if the old one has expired. |

4. In Telegram, send the code to your bot: `/link 123456`. The bot answers "Alexa is linked to this chat." If you asked about a token in the ten minutes before linking, its full report follows by itself.
5. Back in the simulator:

| Say | Expect |
|---|---|
| `send the report to my telegram` | "I've sent the full grass report to your Telegram." The card for the last token you asked about arrives. If the session has closed (see the tip below), say `ask gecko guard to send the report to my telegram`. |
| `send the bonk report to my telegram` | The same, for the token you name. |
| `ask gecko guard is pepe safe` | Something like "17 Solana tokens are called pepe. The most established one, Pepe on SOL, looks medium risk. … I've sent the full report and the ranked list to your Telegram." The card and the list arrive in Telegram. |
| `ask gecko guard to buy five dollars of bonk` | "You want to buy $5 of bonk. Should I send it to your phone for approval?" |
| `yes` | "I've sent it to your Telegram…" and a **Trade request** message arrives in Telegram. Nothing is bought. |
| `compare bonk and wif` | Either a short spoken comparison, or "That one needs a bit more digging than I have time for here. I'll send the full answer to your Telegram." followed by the written answer in Telegram. Two full token checks do not always fit in Alexa's time limit. |
| `could you buy five dollars of bonk` | "I never trade by myself. To send a buy request to your phone, say it as an order with an amount, like: buy $5 of Bonk." Nothing is started. |
| `blah blah blah` (inside an open session) | "Sorry, I didn't catch that. Just ask in your own words, like: is Bonk safe, or what's trending on Solana. You can also say: send the report to my telegram." The session stays open. |

The tokens named in those hints, and in the welcome, are not written in the skill. They are read from the Coingecko API, and the examples take turns, so expect a different token and a different example each time: see [Token names](#token-names).

The simulator shows the request and response JSON for each turn, which is the quickest way to see what Alexa heard: the `{token}` slot for a token check, or the intent name and `{query}` slot for a question. The first response of a session should also carry a `Dialog.UpdateDynamicEntities` directive under `directives` (see [Token names](#token-names)).

### Talking to Gecko Guard

Alexa only passes what you say to the skill while a **session** is open. Outside a session, Alexa answers by herself, which is where a dictionary definition of "code" or "I'm not quite sure how to help you with that" comes from. The skill never saw those requests.

- **"Alexa, open gecko guard"** opens a session. After each answer the skill asks "Anything else?" and listens for about eight seconds, reprompts once, then the session closes. While it is open you can just talk: `is bonk safe`, `what about pengu`, `send it to my phone`.
- **"Alexa, ask gecko guard …"** is a one-shot: it answers and closes straight away. Use this form whenever the session is not open: `Alexa, ask gecko guard is jupiter safe`, `Alexa, ask gecko guard to send the report to my telegram`, `Alexa, ask gecko guard what's the code`.
- The pairing code is the exception to one-shots closing: after "link my telegram" the skill keeps listening so that "what's the code" or "repeat" works. Typing the code into Telegram usually takes longer than the session lasts, so afterwards use the "Alexa, ask gecko guard …" form.
- In the console simulator a session also ends when you see `SessionEndedRequest` in the JSON input, or when the skill's JSON output has `"shouldEndSession": true`. If a line gets a generic Alexa answer, put `ask gecko guard` in front of it.
- "Send the report" (or "send that", "send it") with no token name means whatever you asked about last, in this session or in the last ten minutes: the card for a token, or the full written answer to a question such as "what's trending on Solana". Words like "the report" or "that" are never looked up as a token name.

### Asking questions

You can ask in your own words, and the skill's agent (Claude with Coingecko API tools) decides what to look up. How this works matters when a phrase is not understood:

- **Alexa never gives a skill the whole sentence.** It matches what you said to one of the skill's intents and passes only the slot values. To accept free-form questions, the model has catch-all intents: one `AMAZON.SearchQuery` slot behind the words most questions start with.

  | Starts with | Intent |
  |---|---|
  | what, what's, how, how's, why, which, who, when, where | `QuestionWhatIntent`, `QuestionWhatsIntent`, `QuestionHowIntent` … |
  | is, are, should, can, could, do, does, did, will, would, has | `QuestionIsIntent`, `QuestionAreIntent`, `QuestionShouldIntent` … |
  | tell me, show me, find, compare, explain | `QuestionTellMeIntent`, `QuestionShowMeIntent`, `QuestionFindIntent`, `QuestionCompareIntent`, `QuestionExplainIntent` |
  | question, i have a question, i have a question about, my question is, help me understand, i want to know, i would like to know, i'm wondering | `QuestionIntent` |

- The slot holds what came *after* that first word, and the request does not say which sample matched. That is why each starting word has its own intent: the skill puts the word back (`QuestionWhyIntent` + "did grass pump" becomes "why did grass pump") before the agent sees it.
- **A sentence that starts with none of those words does not reach the agent.** "Trending tokens please" or "Jupiter this week" goes to `AMAZON.FallbackIntent` (you get the hint) or is heard as a token name. Start with a question word, or with "question …" / "tell me …".
- **The fixed intents still win.** "What's the code", "can you send the report to my telegram", "how is my portfolio" and "could you buy $5 of BONK" are recognised for what they are even if Alexa files them under a catch-all, and go to the code, report, portfolio and trade handlers. The agent cannot start a trade.
- **"Is BONK safe" keeps the instant verdict.** A plain safety question about one token is answered by the rule engine as before, whichever intent Alexa matched. Anything else about a token ("how has BONK done this week", "why is BONK risky") goes to the agent.
- **Time limit.** The agent runs on a fast model and has about six seconds including the Coingecko calls. If it cannot finish: with Telegram linked, Alexa says the full answer is coming and it arrives in the chat a few seconds later; if the token was already checked, Alexa speaks the engine's verdict instead; not linked, Alexa asks you to try again (the data is cached by then, so the second try is usually quick).
- **Speech recognition is the weak point.** Alexa has to transcribe an open-ended sentence with made-up token names in it. "Jupiter" and "bonk" are fine; a brand-new ticker may be misheard. The token hints described under [Token names](#token-names) apply to the `{token}` slot only, not to the free text in `{query}`. The simulator's JSON input shows exactly what arrived in `{query}`.
- A follow-up in the same session ("and what about WIF?") carries the last three questions and answers. Up to 20 questions per hour per Alexa account are answered by the agent; token checks are not limited.

### Token names

Alexa recognises a made-up word like "dogwifhat" far better when it has seen it. The `TOKEN` slot type in the model is that list of words. **It is a set of hints for speech recognition, not token data**: whatever Alexa hears is looked up live through the Coingecko API, and a name that is not in the list still reaches the skill as raw text and is looked up as heard. No token name in the model is typed by hand. There are two layers.

**1. The model's values, generated from the Coingecko API.**

```bash
pnpm alexa:sync-tokens             # rewrites the TOKEN type in en-US.json and en-IN.json
pnpm alexa:sync-tokens --dry-run   # fetches and reports, writes nothing
pnpm alexa:sync-tokens --top=500   # more coins than the default 250 (up to 1000)
```

It needs `COINGECKO_API_KEY` in `.env`, makes four API calls, and takes:

- `GET /coins/markets?category=solana-ecosystem`: the 250 largest Solana-ecosystem coins Coingecko lists, by market cap;
- `GET /onchain/networks/solana/trending_pools` for 24h, 6h and 1h: the base token of every pool trending at that moment.

Each token becomes one slot value:

| Part | Where it comes from |
|---|---|
| `id` | the Coingecko coin id (`dogwifcoin`, `jupiter-exchange-solana`), or the mint address for a trending token Coingecko does not list |
| value | the API's name the way it is said: `dogwifhat`, `official trump`, `pump dot fun` |
| synonyms | worked out by rules in `src/alexa/tokenHints.ts`: the ticker (`wif`), spelled where it cannot be said as a word (`j. t. o.`, `u. s. d. c.`, `m. sol`), the name split at capitals (`de bridge`), `<name> coin` and `<name> token`. Digits and symbols become words (`ai sixteen z.`, `hims and hers health`); emoji and non-Latin scripts are dropped |

Rules the generator keeps: lower-case words only (Alexa's rule for slot values), at most 10 synonyms per value, no spoken form under two values (the larger coin keeps it), no bare word that the skill's own phrases use (a coin called "Home" or "Link" is listed as `home coin`, `link token`), a short filter for names not fit to be said, and values sorted by id so that the diff of a re-run shows only what changed in the data. The first run (5 Dec 2026) produced 272 values and about 1,350 spoken forms in a 114 KB model; Alexa allows 1.5 MB and 140 characters per value.

The one thing kept by hand is [`alexa/token-pronunciations.json`](../alexa/token-pronunciations.json): a handful of ways of saying a name that no rule can derive from its spelling ("dog wif hat", "spx sixty nine hundred", "yeezy"). It holds pronunciation only, keyed by Coingecko id. An entry for a token that is not in the API data is ignored.

**Re-run it about once a week**, commit the two JSON files, then paste each into the console's JSON Editor and click **Build skill** (Part 3, step 7). Market-cap order moves slowly; the trending part is stale within days, which is what the second layer is for. The default 250 are the largest coins, and many of them are stablecoins, staked SOL and tokenised stocks; smaller meme coins fall outside it, so use `--top=500` if those matter more to you.

**2. Today's trending tokens, pushed live as dynamic entities.** On "Alexa, open gecko guard" and on the first request of any session, the response carries a `Dialog.UpdateDynamicEntities` directive (`REPLACE`, slot type `TOKEN`) with the tokens in Coingecko's trending Solana pools right now. Alexa adds them to the slot's values for that user without a rebuild.

- The list comes from `GET /onchain/networks/solana/trending_pools` (24h), fetched when the app starts and kept for 15 minutes. **A response never waits for it**: if nothing is cached (first request after a start, or Coingecko not answering), the directive is left out that time and the list is fetched in the background for the next session.
- Amazon's limits: values plus synonyms may not exceed **100** in total, or none of them load. The skill sends up to 20 tokens with at most 4 synonyms each and trims to 100. Alexa keeps them for **30 minutes** per user; each new session replaces them.
- Each entity's `id` is the token's **mint address**. When Alexa matches one, the request lists it under a second authority (`amzn1.er-authority.echo-sdk.dynamic.<skill id>.TOKEN`) beside the model's own. The skill prefers that match and looks the token up by address, so you get the token that is actually trending and not an older one with the same name.
- A match on one of the model's values gives a Coingecko coin id. The skill turns it into the coin's ticker (from `coins/list`, already in memory) and looks that up the usual way, so "3 Solana tokens are called …" still works.
- The entities help from the second thing you say in a session: the first sentence was recognised before the directive arrived. Within 30 minutes they also apply to the next "Alexa, ask gecko guard …".
- Not confirmed: Amazon's documentation shows the directive in responses that keep the session open and does not say whether a one-shot response (which closes the session) may carry it. If the Test tab reports a problem with the response to a one-shot request, set `ALEXA_DYNAMIC_ENTITIES=false` in `.env` and restart: the skill then relies on the model's values alone.

**The tokens named in the skill's own hints** ("For example: is Bonk safe?", "buy $5 of Bonk", the rows of the opening card) are read from the API as well: `GET /coins/markets?category=solana-meme-coins`, largest market cap first, keeping up to eight coins whose name is one plain word that is easy to say (`src/alexa/example.ts`). They are fetched when the app starts and again every six hours, and no response waits for them. Until they have loaded, or if Coingecko cannot be reached, the hints are worded without a token.

**Hints do not repeat.** The skill keeps a short deck of things to say, one of each kind (a safety check, what is trending, a comparison, a week's price change, the wallet, an explanation), built around those names (`src/alexa/suggest.ts`). Every hint in a session takes the next one, each session starts at a different place, a second "didn't catch that" is one short sentence, and "say: link my telegram" is said once per session.

### On a screen

On an Echo Show, or with a **Hub** device chosen in the simulator's **Device Display** panel, each of these comes with a card (APL) while Alexa speaks. A voice-only device gets the speech alone.

| You say | The card |
|---|---|
| `open gecko guard` | The opening screen: the gecko mark, a few things to say, and the two cubes of the Long Tail hackathon behind them. |
| `is <token> safe` | The token's picture and name, the verdict as a coloured badge, price (with the 24h change), liquidity and 24h volume as tiles, and the top three reasons, each tagged with its level. |
| `what's trending on solana` | The trending tokens in order, each with its picture, price and 24h change in green or red. |
| `what's in my wallet` | The total value, the number of holdings, and the three largest. |
| `link my telegram` | The message to send (`/link` and the code, one digit per tile), how long the code lasts, and a QR code. Scanning it opens the bot in Telegram with the code filled in, so tapping **Start** links the account without typing. |

- **The interface must be on** (Part 3, step 11). The skill sends a card only to a device that declares `Alexa.Presentation.APL`; sending one to a device that did not makes Alexa reject the whole response.
- **Token pictures are Coingecko's own**: the coin's image for a listed coin, otherwise the image on the onchain token record. A token with none shows a circle with its first letter. In the wallet card only SOL has a picture when the holdings come from Coingecko's wallet-balances endpoint, which returns no images.
- **The two pictures on the opening screen are served by the app**, from [`web/alexa`](../web/alexa) at `/assets/alexa`. The skill has to know its own public address to point Alexa at them: `PUBLIC_BASE_URL`, or on Render the `RENDER_EXTERNAL_URL` that Render sets by itself. With neither, the opening screen is drawn without them.
- **The QR code is drawn by the screen**, as a vector graphic written into the card (`src/alexa/qr.ts`), so no picture of a pairing code is ever hosted. It points at `https://telegram.me/<bot>?start=link_<code>` (the same as `t.me`, which some networks block), which the bot treats like `/link <code>`.
- The gecko mark and the cubes are Coingecko's and the hackathon's artwork. The colours of the cards follow Coingecko's; nothing else of theirs is used.
- The layout is one APL document for every card, in `src/alexa/apl.ts`. Three things fail without any error on a device and are noted there: the `payload` parameter is the whole `datasources` object, a `Container` has no background colour, and padding in percent is ignored.

### On a real Echo or the Alexa app

A skill in the Development stage is available on every device signed in to the **same Amazon account** as the developer console. Nothing to install.

1. On the Echo, or in the Alexa app (tap the Alexa button), say: **"Alexa, open gecko guard."**
2. Then: **"Is bonk safe?"**
3. One-shot form: **"Alexa, ask gecko guard is jupiter safe."**
4. **"Alexa, ask gecko guard to link my telegram."** Send the code to the bot.

If Alexa says she cannot find the skill, see Troubleshooting below.

### Without Alexa at all (local only)

To post a hand-made request at your own machine, start the app with verification off. Never do this on a public URL.

```bash
ALEXA_VERIFY_SIGNATURE=false ALEXA_SKILL_ID= pnpm dev
curl -s -X POST http://localhost:3000/alexa -H 'content-type: application/json' --data @alexa/sample-requests/launch.json
curl -s -X POST http://localhost:3000/alexa -H 'content-type: application/json' --data @alexa/sample-requests/ask-token.json
curl -s -X POST http://localhost:3000/alexa -H 'content-type: application/json' --data @alexa/sample-requests/question.json
```

`question.json` is "what's trending on solana today" as Alexa would send it: intent `QuestionWhatsIntent` with `query` = "trending on solana today".

With verification on (the default), the same `curl` returns `400 … Missing Certificate for the skill request`. That is the endpoint working correctly.

## Part 6: let judges try it (beta test)

A Development-stage skill only works for your own account. Certification is not needed for a hackathon; a beta test is. Judges can always use the Telegram bot without any of this, so treat the skill as the extra.

1. **Distribution** tab, **Skill Preview**: fill in the public name, one-sentence and full descriptions, three example phrases, and upload the small and large icons. Text for these is in [`alexa/skill-package/skill.json`](../alexa/skill-package/skill.json) (the example phrases name no token, so they stay true whatever the market does), and the icons are [`icon-small-108.png`](../alexa/skill-package/assets/icon-small-108.png) and [`icon-large-512.png`](../alexa/skill-package/assets/icon-large-512.png) in `alexa/skill-package/assets`. Do this for each language.
2. **Distribution**, **Privacy & Compliance**: answer the questions (no purchases, no personal information collected, not directed at children, no advertising) and tick the export-compliance box.
3. **Distribution**, **Availability**: leave "Public" and "all countries and regions" selected.
4. **Certification** tab, **Validation**: click **Run** and fix anything it flags.
5. Back on **Distribution**, **Availability**: expand **Beta Test** and click **Start Test** (it stays greyed out until steps 1 to 4 pass).
6. Under **Manage link access**, add each judge's **Amazon account email** (the one their Alexa is signed in with) and click **Add**. Up to 500 testers.
7. Copy the link under **Share link** and send it to them yourself. Amazon does not email testers.
8. The judge opens the link **on a phone**, signs in, accepts the terms, then says "Alexa, open gecko guard".

A beta runs for at most 90 days. The endpoint must stay reachable the whole time, so host it (Part 7) rather than leaving a laptop tunnel up.

## Part 7: host it

Any host that runs the [`Dockerfile`](../Dockerfile), or Node 22 with `pnpm install && pnpm build` and `node dist/index.js`, will do. Two are described here.

### On Render

1. Create a **Web Service** from the GitHub repository, with Docker as the runtime so that Render builds the `Dockerfile`. With auto-deploy on, every push to `main` is deployed.
2. Under **Environment**, set what `.env` holds: `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `TELEGRAM_BOT_TOKEN`, `ALEXA_SKILL_ID`, and `ANTHROPIC_API_KEY` for questions. Set `PUBLIC_BASE_URL` to the service's address (`https://<name>.onrender.com`) if you want wallets and trading. The pictures on Alexa's opening screen work without it, from the `RENDER_EXTERNAL_URL` Render sets itself.
3. Keep it to **one instance**, for the reason given below, and on a plan that does not sleep: Alexa needs an answer within about 8 seconds, and Telegram long polling stops while the service is asleep.
4. Links between Alexa accounts and Telegram chats are kept in `DATA_DIR`. Render's filesystem is wiped on each deploy unless you add a **Disk** and point `DATA_DIR` at it; without one, everyone links again after a deploy.
5. Set the skill's endpoint (Part 3, step 9) to `https://<name>.onrender.com/alexa`, with the same wildcard-certificate option.

### On Fly.io

[`fly.toml`](../fly.toml) describes one small always-on machine with a 1 GB volume for the link file. It has not been deployed yet. Install the CLI yourself (<https://fly.io/docs/flyctl/install/>), then from the project folder:

```bash
fly auth login
fly apps create gecko-guard-yourname          # pick a free name and put it in fly.toml as `app`
fly volumes create gecko_guard_data --size 1 --region bom
fly secrets set \
  COINGECKO_API_KEY=... COINGECKO_PLAN=demo \
  TELEGRAM_BOT_TOKEN=... \
  ALEXA_SKILL_ID=amzn1.ask.skill.... \
  PUBLIC_BASE_URL=https://gecko-guard-yourname.fly.dev
fly deploy
fly scale count 1
curl https://gecko-guard-yourname.fly.dev/healthz
```

Then set the skill's endpoint (Part 3, step 9) to `https://gecko-guard-yourname.fly.dev/alexa`, same certificate option.

Two things to keep in mind:

- **One machine only.** Two machines would both long-poll Telegram (Telegram rejects the second) and would not share pairing codes.
- **Stop the copy on your laptop first.** The same bot token cannot be polled from two places.

With Docker instead: `docker compose up --build` publishes port 3000 and keeps links in the `gecko-guard-data` volume. Put any HTTPS reverse proxy or tunnel in front of port 3000.

## How it behaves

| You say | What happens |
|---|---|
| "is BONK safe", "tell me about BONK", "what do you think about BONK token", "how is BONK doing", "should I buy BONK" | Verdict first, then the top one or two concerns from the risk engine, in under about 40 words. Linked: the full verdict card goes to Telegram. "Should I buy" gets the same explanation; it is never treated as an order. |
| a name several tokens share | Says how many Solana tokens use the name, describes the most established one, and sends the ranked list to Telegram. |
| the name of a token that is trending today | Recognised through the dynamic entities sent at the start of the session, and checked by its mint address: the verdict is for the trending token itself. See [Token names](#token-names). |
| "link my telegram" | Speaks a six-digit code (10 minutes, single use) and keeps listening. Send `/link 123456` to the bot. `/unlink` removes it. |
| "what's the code", "repeat the code" | Reads the code you already have while it is valid. Issues a new one only if it has expired; if it was already used, says you are linked. |
| "send the report to my telegram", "send it to my phone", "send the BONK report to my telegram" | Sends the full card for the token you name. With no token named, sends whatever you asked about last: that token's card, or the written answer to your last question. Not linked: tells you how to link, and sends a token's report by itself if you link within ten minutes. |
| "what's trending on Solana", "how has JUP done this week", "why is BONK rated risky", "compare BONK and WIF", "what is a rug pull", "question: how do wallets work" | The agent answers in about 40 words, keeps the session open and asks "Anything else?". Too slow for voice: the written answer goes to Telegram (linked), or you are asked to try again (not linked). See [Asking questions](#asking-questions). |
| "repeat", "say that again" | Says the last answer again. |
| anything it does not understand | A hint that you can ask in your own words, and the session stays open. |
| "buy $5 of BONK", "sell half my BONK" | Reads the order back and asks. On "yes" the trade card goes to Telegram with its approve buttons, and Alexa says "I've sent it to your phone for approval. Nothing is bought until you approve it in your wallet." **Alexa never executes a trade.** If no wallet is connected the connect link is sent instead; if the trade is refused (a limit, no balance) the reason is sent. Either way Alexa says which. See [docs/trading.md](trading.md). |
| "what's in my wallet", "show my portfolio" | Speaks the total value and the three biggest holdings, and sends the full list to Telegram. With no wallet connected, sends the connect link. |
| "connect my wallet" | Sends the connect buttons to Telegram. A wallet can only be connected from the wallet app on the phone. |

Design points worth knowing when you demo it:

- **Time limit.** Alexa drops a response after about 8 seconds. The skill answers by 7 seconds no matter what: if a token lookup is still running it says so and finishes the report on Telegram.
- **Slow answers.** After 2 seconds without an answer Alexa says "I'm on it. One moment." (a progressive response, `src/alexa/progress.ts`); that fills the silence and buys no extra time. A question still unanswered at 7 seconds is worked on again in the background for up to 20 seconds while Alexa says "say yes to hear the answer". "Yes" speaks it, "no" drops it, and a new question replaces it.
- **No model writes a spoken verdict.** For a token check the answer is assembled from the risk engine's own phrases and numbers taken from Coingecko API data, rounded and written as words ("130 thousand dollars"). Claude, when configured, writes the longer explanation on the Telegram card, where the number guard applies.
- **Questions are answered by the agent, under a guard.** Its spoken answer may only contain numbers that are in the Coingecko data it fetched for that question, a verdict only as the risk engine reported it, and no advice. An answer that fails the check twice is replaced by a fixed sentence. Symbols and emoji are turned into words or dropped before Alexa speaks.
- **Voice is not authority.** Anyone in the room can talk to a speaker, so voice can only *ask* for a trade card to be sent to the linked phone. The card is approved, or ignored, in the wallet app by the wallet's owner. Buying, selling and the portfolio need `PUBLIC_BASE_URL` and a connected wallet: [docs/trading.md](trading.md).
- **The interaction model has a `ConnectWalletIntent`.** If your skill was built from an earlier copy of the model, paste `en-US.json` (and `en-IN.json`) into the JSON Editor again and build. Until then "connect my wallet" still works when Alexa files it under a question intent, but less reliably.
- **Linking.** The code is spoken by Alexa and typed into Telegram, never the other way round, so speech recognition cannot garble it. Links are stored in `DATA_DIR/links.json`. If you disable and re-enable the skill, Amazon gives you a new user ID and you link again.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Test tab: "There was a problem with the requested skill's response" | Alexa could not reach the endpoint or got a non-200. Check the tunnel is running, the endpoint ends in `/alexa`, and look at the app's log for `alexa: request refused`. |
| App log: `alexa: request refused {"status":400}` on real Alexa requests | `ALEXA_SKILL_ID` in `.env` is not this skill's ID, or the computer's clock is more than 150 seconds off. |
| Test tab mentions SSL or certificate | Wrong option in the certificate drop-down (Part 3, step 9), or Alexa does not trust the tunnel's certificate. Try the other tunnel or Fly.io. |
| "Alexa, open gecko guard" on the device: "I don't know that" | The device is on a different Amazon account from the developer console, or its language is not one the skill has. Add the device's English locale (Part 3, step 6) and rebuild. If you have separate amazon.com and amazon.in accounts under one email, the console and the device may be on different ones. |
| Device upgraded to Alexa+ | Amazon says existing skills remain available to customers on the original Alexa experience. Whether a development-stage skill opens on an Alexa+ account is unconfirmed. Test in the console simulator and on a device that is not on Alexa+. |
| Alexa answers with a definition, a web answer or "I'm not quite sure how to help you with that" | The session had closed, so Alexa answered instead of the skill. Start the sentence with "Alexa, ask gecko guard …", or say "Alexa, open gecko guard" first. See [Talking to Gecko Guard](#talking-to-gecko-guard). |
| A phrase from this guide is not understood, though the backend is up to date | The console still has the old interaction model. Paste the current `en-US.json` / `en-IN.json` into the JSON Editor and click **Build skill** for each locale (Part 3, step 7). |
| A question gets "I can only check tokens right now" | `ANTHROPIC_API_KEY` is not set (or the app was not restarted after adding it), so the agent is off. |
| A question gets the "didn't catch that" hint, or a token verdict for a strange name | The sentence did not start with one of the words in [Asking questions](#asking-questions), so no question intent matched. Rephrase it as a question ("what is…", "how has…"), or start with "question …". Check the intent name in the simulator's JSON input. |
| Questions often end in "I'll send the full answer to your Telegram" | The answer did not fit in Alexa's time limit, usually because a token had to be checked from scratch (around ten Coingecko calls). Asking again within a minute uses cached data. `AGENT_VOICE_MODEL` should stay a fast model. |
| Alexa hears the wrong token | Look at the `token` slot in the simulator's JSON input. Run `pnpm alexa:sync-tokens` to refresh the names from the Coingecko API (`--top=500` reaches smaller coins), paste both model files, and rebuild. If the name is there but is said in a way its spelling does not show, add that way of saying it to `alexa/token-pronunciations.json` and run the command again. Do not edit the `TOKEN` values in the model files: the next run overwrites them. Unknown names still come through as raw text and are looked up as heard. |
| The first response of a session is rejected, or the Test tab complains about `Dialog.UpdateDynamicEntities` | Set `ALEXA_DYNAMIC_ENTITIES=false` in `.env` and restart. A 403 for the directive means more than 100 entities were sent, which the skill's own cap should prevent. See [Token names](#token-names). |
| A trending token is still misheard | The directive only goes out when the trending list is already cached, and it helps from the second sentence of a session. Check the first response's JSON for `directives`; if it is missing, look for `could not refresh trending tokens` in the app's log. |
| A device with a screen shows Alexa's own title page, or nothing, in place of a card | **Alexa Presentation Language** is off for the skill (Part 3, step 11), or the model was not rebuilt after switching it on. The request JSON should list `Alexa.Presentation.APL` under `context.System.device.supportedInterfaces`. |
| The opening screen has no gecko mark and no artwork | The app does not know its public address. Set `PUBLIC_BASE_URL` (on Render, `RENDER_EXTERNAL_URL` is used when it is not set) and check that `https://<host>/assets/alexa/gecko.png` opens in a browser. |
| Hints never name a token | The example tokens have not been fetched from Coingecko yet, or the call failed. Look for `could not refresh the example tokens` in the log. |
| `/link` says the code isn't valid | Codes last 10 minutes, work once, and are forgotten if the app restarts. Ask Alexa for a new one. |
| "Checking bonk is taking longer than usual" every time | Coingecko calls are slow or being rate-limited (one lookup makes around ten calls). Check the log for `Coingecko retry`. |
| HTTP server could not start: port 3000 is already in use | Set `PORT=3001` in `.env` and point the tunnel at that port. The Telegram bot keeps working either way. |
