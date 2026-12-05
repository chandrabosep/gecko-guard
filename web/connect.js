/*
 * Connect page: proves a wallet belongs to the person in a Telegram chat.
 *
 *   wallet.connect()            -> the address
 *   POST /w/api/connect/challenge -> the exact message to sign (built by the server)
 *   wallet.signMessage(message) -> a signature. Not a transaction, no fee.
 *   POST /w/api/connect/verify  -> the server checks the signature and links chat <-> address
 */
(function () {
  "use strict";

  var GG = window.GG;
  var el = GG.el;
  var info = null;
  var wallet = null;

  function backToTelegram(label) {
    return info && info.bot ? GG.linkButton(label || "Back to Telegram", info.bot, "secondary") : null;
  }

  function showDeadLink(message) {
    GG.render([
      el("h1", { text: "This link can't be used" }),
      el("p", { class: "lead", text: message }),
      el("div", { class: "actions" }, [backToTelegram()]),
    ]);
  }

  function showStart(problem) {
    var children = [
      el("h1", { text: "Connect your wallet" }),
      el("p", { class: "lead", text: "This links your wallet to the Telegram chat of " + info.chat + ", so Gecko Guard can show your portfolio there and prepare trades for you to approve." }),
    ];
    if (problem) children.push(GG.notice("error", [problem]));
    if (!wallet) {
      children.push(GG.openInWalletBlock());
    } else {
      children.push(
        GG.notice("info", [
          "Two prompts from " + wallet.name + ": first to connect, then to sign a short message. The message proves the wallet is yours. It is not a transaction, costs nothing and cannot move funds.",
        ]),
        el("div", { class: "actions" }, [GG.button("Connect " + wallet.name, connect), backToTelegram("Cancel")]),
      );
    }
    GG.render(children);
  }

  function showWorking(text) {
    GG.render([el("h1", { text: "Connect your wallet" }), GG.status(text, true)], true);
  }

  function showDone(address) {
    GG.render([
      el("p", { class: "big", "aria-hidden": "true", text: "✓" }),
      el("h1", { text: "Wallet connected" }),
      el("p", { class: "lead", text: "Gecko Guard stored only this address:" }),
      el("p", { class: "mono", text: address }),
      el("p", { text: "Go back to Telegram. Try /portfolio, or ask to buy or sell. Every trade will come back here for your approval." }),
      el("div", { class: "actions" }, [info.bot ? GG.linkButton("Back to Telegram", info.bot) : null]),
    ]);
  }

  function failure(answer) {
    return (answer && answer.error && answer.error.message) || "Something went wrong. Please try again.";
  }

  function connect() {
    var address = "";
    showWorking("Waiting for " + wallet.name + " to connect…");
    wallet
      .connect()
      .then(function (account) {
        address = account;
        showWorking("Getting the message to sign…");
        return GG.api("POST", "/w/api/connect/challenge", { t: GG.token, account: address });
      })
      .then(function (challenge) {
        if (!challenge.ok) throw { shown: failure(challenge), dead: challenge.error && challenge.error.code === "unknown_link" };
        showWorking("Check the message in " + wallet.name + " and sign it. It is not a transaction.");
        return wallet.signMessage(new TextEncoder().encode(challenge.message));
      })
      .then(function (signature) {
        showWorking("Checking the signature…");
        return GG.api("POST", "/w/api/connect/verify", { t: GG.token, account: address, signature: GG.base64Encode(signature) });
      })
      .then(function (verified) {
        if (!verified.ok) throw { shown: failure(verified), dead: verified.error && verified.error.code === "unknown_link" };
        showDone(verified.address);
      })
      .catch(function (err) {
        if (err && err.dead) showDeadLink(err.shown);
        else if (err && err.shown) showStart(err.shown);
        else if (GG.userDeclined(err)) showStart("You declined in the wallet. Nothing was changed.");
        else showStart("The wallet could not finish that. Nothing was changed. Please try again.");
      });
  }

  function start() {
    if (!GG.token) {
      showDeadLink("This page only works from the button Gecko Guard sends you in Telegram. Send /wallet there to get one.");
      return;
    }
    Promise.all([GG.api("GET", "/w/api/connect?t=" + encodeURIComponent(GG.token)), GG.findWallet(2000)]).then(function (results) {
      var answer = results[0];
      wallet = results[1];
      if (!answer.ok) {
        info = { bot: answer.bot || null };
        showDeadLink(failure(answer));
        return;
      }
      info = answer;
      showStart();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
