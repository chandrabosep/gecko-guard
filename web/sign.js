/*
 * Sign page: the last step of a trade, inside the user's wallet app.
 *
 *   GET  /w/api/trade            what the trade is, in the same words as the Telegram card
 *   wallet.connect()             which wallet is here
 *   POST /w/api/trade/order      a FRESH Jupiter order for that wallet (a swap transaction lives about a minute)
 *   wallet.signTransaction(tx)   the wallet shows what will change and the user approves or declines
 *   POST /w/api/trade/submit     the signed transaction goes to Jupiter, which lands it
 *
 * The page never sees a key. If the user declines in the wallet, nothing is sent.
 */
(function () {
  "use strict";

  var GG = window.GG;
  var el = GG.el;
  var trade = null;
  var wallet = null;
  var busy = false;

  function backToTelegram(label, kind) {
    return trade && trade.bot ? GG.linkButton(label || "Back to Telegram", trade.bot, kind === undefined ? "secondary" : kind) : null;
  }

  function rowsBlock(rows) {
    return el(
      "dl",
      { class: "rows" },
      rows.map(function (row, index) {
        return el("div", { class: "row" + (index < 2 ? " primary" : "") }, [
          el("dt", { text: row.label }),
          el("dd", {}, [document.createTextNode(row.value), row.note ? el("span", { class: "note", text: row.note }) : null]),
        ]);
      }),
    );
  }

  function riskBlock() {
    var risk = trade.risk;
    if (!risk) return GG.notice("info", ["SOL is Solana's own coin. Gecko Guard's risk check is for tokens, so there is no rating here."]);
    var title = risk.level === "red" ? "High risk token. " + risk.headline : "Risk check: " + risk.label + ". " + risk.headline;
    var paragraphs = [title];
    if (risk.level === "red" && trade.side === "buy") paragraphs.push("You could lose everything you put into this token.");
    return GG.notice(risk.level, paragraphs, risk.concerns);
  }

  function metaBlock() {
    return el("div", { class: "meta" }, [
      el("div", {}, [document.createTextNode(trade.token.symbol + " contract address: "), el("span", { class: "mono", text: trade.token.mint })]),
      el("div", {}, [document.createTextNode("Wallet this trade is for: "), el("span", { class: "mono", text: trade.wallet })]),
      el("div", { text: "Risk rating is Gecko Guard's own analysis, not financial advice." }),
    ]);
  }

  function summary(extra) {
    var name = trade.token.name && trade.token.name.toLowerCase() !== trade.token.symbol.toLowerCase() ? " (" + trade.token.name + ")" : "";
    return [el("h1", { text: trade.title + name }), el("p", { class: "lead", text: trade.lead })].concat([rowsBlock(trade.rows), riskBlock(), metaBlock()], extra || []);
  }

  function showDead(title, message) {
    GG.render([el("h1", { text: title }), el("p", { class: "lead", text: message }), el("div", { class: "actions" }, [backToTelegram("Back to Telegram", "")])]);
  }

  function showReady(problem, retryLabel) {
    busy = false;
    var extra = [];
    if (problem) extra.push(GG.notice("error", [problem]));
    if (trade.needsRiskAck) {
      extra.push(
        GG.notice("red", ["This token is rated high risk. To continue, go back to Telegram and tap “I understand the risk” on the trade card. Then open the approve button it shows."]),
        el("div", { class: "actions" }, [backToTelegram("Back to Telegram", "")]),
      );
    } else if (!wallet) {
      extra.push(GG.openInWalletBlock());
    } else {
      extra.push(
        el("p", { class: "meta", text: "When you continue, a fresh quote is fetched and " + wallet.name + " shows exactly what will leave and enter your wallet. You approve or decline there." }),
        el("div", { class: "actions" }, [GG.button(retryLabel || "Continue to " + wallet.name, approve), GG.button("Cancel this trade", cancel, "quiet")]),
      );
    }
    GG.render(summary(extra));
  }

  function showWorking(text) {
    GG.render(summary([GG.status(text, true)]), true);
  }

  /** The fresh quote pays out noticeably less than the card showed: ask before the wallet opens. */
  function showMoved(order) {
    busy = false;
    trade.rows = order.rows;
    GG.render(
      summary([
        GG.notice("yellow", [order.movedNote]),
        el("div", { class: "actions" }, [
          GG.button("Continue with the new quote", function () {
            sign(order);
          }),
          GG.button("Cancel this trade", cancel, "quiet"),
        ]),
      ]),
    );
  }

  function showResult(result) {
    busy = false;
    var good = result.status === "success";
    var children = [
      el("p", { class: "big", "aria-hidden": "true", text: good ? "✓" : result.status === "failed" ? "✕" : "…" }),
      el("h1", { text: result.headline }),
    ];
    result.lines.forEach(function (line) {
      children.push(el("p", { text: line }));
    });
    var actions = [];
    if (result.explorerUrl) actions.push(GG.linkButton("View on Solscan", result.explorerUrl, good ? "secondary" : ""));
    actions.push(backToTelegram("Back to Telegram", good ? "" : "secondary"));
    children.push(el("div", { class: "actions" }, actions));
    children.push(el("p", { class: "meta", text: "The result has also been sent to your Telegram chat." }));
    GG.render(children);
  }

  function failure(answer) {
    return (answer && answer.error && answer.error.message) || "Something went wrong. Nothing was sent.";
  }

  function handleRefusal(answer) {
    var code = answer.error && answer.error.code;
    if (code === "unknown_link" || code === "already_used" || code === "cancelled") {
      showDead(code === "cancelled" ? "Trade cancelled" : "This link can't be used", failure(answer));
      return;
    }
    if (code === "risk_not_acknowledged") trade.needsRiskAck = true;
    showReady(failure(answer), answer.error && answer.error.retry ? "Get a fresh quote" : undefined);
  }

  function sign(order) {
    if (busy) return;
    busy = true;
    showWorking("Check the amounts in " + wallet.name + " and approve. The quote is good for about a minute.");
    var transaction;
    try {
      transaction = GG.base64Decode(order.transaction);
    } catch (err) {
      showReady("The quote could not be read. Nothing was sent.", "Get a fresh quote");
      return;
    }
    wallet
      .signTransaction(transaction)
      .then(function (signed) {
        showWorking("Approved. Sending the swap… this can take up to a minute. Keep this page open.");
        return GG.api("POST", "/w/api/trade/submit", { t: GG.token, signedTransaction: GG.base64Encode(signed) });
      })
      .then(function (answer) {
        if (!answer.ok) {
          handleRefusal(answer);
          return;
        }
        showResult(answer.result);
      })
      .catch(function (err) {
        if (GG.userDeclined(err)) showReady("You declined in the wallet. Nothing was sent.", "Try again with a fresh quote");
        else showReady("The wallet could not sign that. Nothing was sent.", "Try again with a fresh quote");
      });
  }

  function approve() {
    if (busy) return;
    busy = true;
    showWorking("Waiting for " + wallet.name + " to connect…");
    wallet
      .connect()
      .then(function (account) {
        showWorking("Getting a fresh quote from Jupiter…");
        return GG.api("POST", "/w/api/trade/order", { t: GG.token, account: account });
      })
      .then(function (order) {
        busy = false;
        if (!order.ok) {
          handleRefusal(order);
          return;
        }
        trade.rows = order.rows;
        if (order.moved) showMoved(order);
        else sign(order);
      })
      .catch(function (err) {
        if (GG.userDeclined(err)) showReady("You declined to connect. Nothing was sent.");
        else showReady("The wallet could not connect. Nothing was sent.");
      });
  }

  function cancel() {
    if (busy) return;
    busy = true;
    GG.api("POST", "/w/api/trade/cancel", { t: GG.token }).then(function () {
      showDead("Trade cancelled", "Nothing was bought or sold.");
    });
  }

  function start() {
    if (!GG.token) {
      showDead("This link can't be used", "This page only works from the approve button on a Gecko Guard trade card in Telegram.");
      return;
    }
    Promise.all([GG.api("GET", "/w/api/trade?t=" + encodeURIComponent(GG.token)), GG.findWallet(2000)]).then(function (results) {
      var answer = results[0];
      wallet = results[1];
      if (!answer.ok) {
        trade = { bot: answer.bot || null };
        showDead("This link can't be used", failure(answer));
        return;
      }
      trade = answer;
      if (trade.result) showResult(trade.result);
      else if (trade.status === "cancelled") showDead("Trade cancelled", "Nothing was bought or sold.");
      else if (trade.status !== "pending") showDead("This trade was already sent", "Each approval link works once. Check your Telegram chat for the result.");
      else showReady();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
