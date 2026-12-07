# Gecko Guard on Alexa

![An Echo and an Echo Show. The screen shows Gecko Guard's rating for Jupiter: Looks okay.](../web/site/img/og.jpg)

Your Alexa, now your Solana assistant. Ask her whether a token is safe, what's trending, how a coin has done this week or what's in your wallet, or have a buy sent to your phone to approve. She answers out loud in plain English, an Echo Show also shows a card, and the full answer goes to your Telegram.

The skill is in beta and is not in the Alexa store yet. Until it is, you try it by pasting it into your own Alexa developer console. There is no code to run: your copy of the skill talks to our hosted app.

## Try it in the Alexa developer console

You need a free [Amazon developer account](https://developer.amazon.com/alexa/console/ask).

1. **Create a skill.** In the [console](https://developer.amazon.com/alexa/console/ask) click **Create Skill**. Name it `Gecko Guard`, pick **English (US)**, then choose **Other**, **Custom**, **Provision your own** and **Start from Scratch**.
2. **Copy the model.** Open [`en-US.json`](https://raw.githubusercontent.com/chandrabosep/gecko-guard/main/alexa/skill-package/interactionModels/custom/en-US.json) and copy all of it.
3. **Paste it.** In the console open **Interaction Model**, then **JSON Editor**. Replace what is there with what you copied and click **Save**.
4. **Set the endpoint.** Open **Endpoint**, choose **HTTPS**, and paste this as the **Default Region**:

   ```
   https://gecko-guard.onrender.com/alexa
   ```

   In the drop-down beside it choose "My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority". Click **Save**.
5. **Turn on the screen cards.** Open **Interfaces**, switch on **Alexa Presentation Language** and save. Skip this if you only want voice.
6. **Build.** Click **Build skill** and wait for it to finish. Warnings about utterance conflicts are expected.
7. **Test.** Open the **Test** tab, set it to **Development**, and type `open gecko guard`, then `is bonk safe`. Choose a **Hub** device to see the cards.

It also works on your own Echo or the Alexa app, with nothing to install, as long as the device is signed in to the same Amazon account: say "Alexa, open Gecko Guard". If your device is set to English (India), add that locale under **Language settings** and paste [`en-IN.json`](https://raw.githubusercontent.com/chandrabosep/gecko-guard/main/alexa/skill-package/interactionModels/custom/en-IN.json) the same way.

No developer account? The [Telegram bot](https://telegram.me/gecko_guard_bot) runs the same checks with nothing to set up.

## What to say

| Say | What you get |
|---|---|
| "Alexa, open Gecko Guard" | A welcome. The skill then keeps listening, so you can just talk. |
| "Is Bonk safe?" | A rating and the main reasons behind it. |
| "What's trending on Solana?" | A few trending tokens, and a reminder that trending is not the same as safe. |
| "Find the top 3 Solana AI tokens" | The coins in order. |
| "How has Jupiter done this week?" | The week's change in a sentence or two. |
| "Link my Telegram" | A six-digit code. Send `/link` and the code to the bot once. |
| "Send that to my Telegram" | The full report for whatever you asked last. |
| "What's in my wallet?" | Your total and your three biggest holdings, once a wallet is connected in Telegram. |
| "Buy $5 of Bonk" | A trade request on your phone. Alexa never trades: you approve it in your own wallet app. |

When the skill is not already open, start with "Alexa, ask Gecko Guard", as in "Alexa, ask Gecko Guard is Jupiter safe?".

## Run your own backend

To point the skill at your own copy of the app instead of ours:

1. **Run the app** with a `.env` that has `COINGECKO_API_KEY` and `TELEGRAM_BOT_TOKEN` (add `ANTHROPIC_API_KEY` for free-form questions such as "what's trending"):

   ```bash
   pnpm install
   pnpm dev
   curl http://localhost:3000/healthz     # {"ok":true}
   ```

2. **Give it a public address.** Alexa only calls public HTTPS addresses.

   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```

   It prints an address like `https://random-words-here.trycloudflare.com`, new each time you start it. `ngrok http 3000` works the same way, or [host the app](#host-it).
3. **Use that address** plus `/alexa` as the endpoint in step 4 above, and put it in `.env` as `PUBLIC_BASE_URL`.
4. **Tell the app which skill it serves.** Copy **Your Skill ID** from the Endpoint page into `.env` and restart:

   ```
   ALEXA_SKILL_ID=amzn1.ask.skill.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
   ```

   The app then refuses requests from any other skill. Every request is also checked for Alexa's signature.

Whenever the model files change, paste them into the console and build again: the console keeps its own copy.

## Let other people try it

A skill in development only works on your own account. A beta test opens it to others without certification.

1. **Distribution:** fill in **Skill Preview** (the text is in [`skill.json`](../alexa/skill-package/skill.json), the icons in [`assets`](../alexa/skill-package/assets)), **Privacy & Compliance** and **Availability**, for each language.
2. **Certification**, then **Validation:** click **Run** and fix what it flags.
3. **Distribution**, **Availability**, **Beta Test:** click **Start Test**, add each tester's Amazon account email, and send them the share link yourself. Amazon does not email testers.
4. The tester opens the link on a phone, signs in, accepts, and says "Alexa, open Gecko Guard".

A beta runs for at most 90 days and the endpoint has to stay reachable throughout, so host the app first.

## Host it

Any host that runs the [`Dockerfile`](../Dockerfile) works. On Render:

1. Create a **Web Service** from the GitHub repository with Docker as the runtime. With auto-deploy on, every push to `main` is deployed.
2. Under **Environment** set `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `TELEGRAM_BOT_TOKEN`, `ALEXA_SKILL_ID` and `ANTHROPIC_API_KEY`. Set `PUBLIC_BASE_URL` to the service's address for wallets and trading.
3. Keep it to one instance, on a plan that does not sleep. Alexa needs an answer within about 8 seconds, and a second instance cannot share the Telegram bot.
4. Add a **Disk** and point `DATA_DIR` at it. Without one, everyone links Telegram again after each deploy.
5. Set the skill's endpoint to `https://<name>.onrender.com/alexa`.

Fly.io and Docker Compose are covered in the [reference](alexa-reference.md#hosting-on-flyio).

## If it does not work

| Symptom | Fix |
|---|---|
| Test tab: "There was a problem with the requested skill's response" | Alexa could not reach the endpoint. Check the endpoint ends in `/alexa`, and that the tunnel is running if you use your own backend. |
| "Alexa, open Gecko Guard" gets "I don't know that" | The device is on a different Amazon account from the console, or uses an English locale the skill does not have. |
| Alexa answers with a definition or a web result | The skill was not open, so Alexa answered herself. Start with "Alexa, ask Gecko Guard". |
| A phrase is not understood | The console still has an old model. Paste the model again and build. |
| An Echo Show shows no card | **Alexa Presentation Language** is off, or the skill was not rebuilt after turning it on. |
| `/link` says the code isn't valid | Codes last 10 minutes, work once, and are forgotten when the app restarts. Ask for a new one. |

The [reference](alexa-reference.md) has the full list, along with how the skill listens, how token names and screen cards work, and every phrase to test.
