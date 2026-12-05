/*
 * Shared by the connect page and the sign page: finding the wallet that this
 * in-app browser provides, small byte helpers, same-origin API calls and DOM
 * helpers. Plain script, no build step, nothing loaded from another origin.
 *
 * A wallet is reached in one of two ways:
 *   1. the provider object the wallet app injects (window.phantom.solana, window.solflare)
 *   2. the Wallet Standard registration events, for any other Solana wallet
 * Both are wrapped in the same three-method shape: connect, signMessage, signTransaction.
 * Nothing here can sign by itself. Every signature is a prompt in the wallet app.
 */
(function () {
  "use strict";

  var GG = (window.GG = {});

  GG.token = new URLSearchParams(window.location.search).get("t") || "";

  // ------------------------------------------------------------------ bytes

  var B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

  GG.base64Encode = function (bytes) {
    var text = "";
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return window.btoa(text);
  };

  GG.base64Decode = function (text) {
    var raw = window.atob(text);
    var bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  };

  GG.base58Decode = function (text) {
    var zeros = 0;
    while (zeros < text.length && text[zeros] === "1") zeros++;
    var bytes = [];
    for (var i = zeros; i < text.length; i++) {
      var carry = B58.indexOf(text[i]);
      if (carry < 0) throw new Error("not base58");
      for (var j = 0; j < bytes.length; j++) {
        carry += bytes[j] * 58;
        bytes[j] = carry & 0xff;
        carry >>= 8;
      }
      while (carry > 0) {
        bytes.push(carry & 0xff);
        carry >>= 8;
      }
    }
    var out = new Uint8Array(zeros + bytes.length);
    for (var k = 0; k < bytes.length; k++) out[zeros + k] = bytes[bytes.length - 1 - k];
    return out;
  };

  /** Wallets hand bytes back in several shapes. This accepts all the ones seen in the wild. */
  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (value && Array.isArray(value.data)) return Uint8Array.from(value.data);
    if (typeof value === "string") return GG.base58Decode(value);
    throw new Error("The wallet returned something unexpected.");
  }

  // ----------------------------------------------------------------- wallets

  function injectedWallet(provider, name) {
    return {
      name: name,
      connect: function () {
        return Promise.resolve(provider.connect()).then(function (result) {
          var key = (result && result.publicKey) || provider.publicKey;
          if (!key) throw new Error("The wallet did not share an address.");
          return key.toString();
        });
      },
      signMessage: function (bytes) {
        return Promise.resolve(provider.signMessage(bytes, "utf8")).then(function (result) {
          return toBytes(result && result.signature ? result.signature : result);
        });
      },
      signTransaction: function (bytes) {
        var web3 = window.solanaWeb3;
        // The wallet expects a transaction object. Without the library (it failed to load) a minimal stand-in is tried.
        var tx =
          web3 && web3.VersionedTransaction
            ? web3.VersionedTransaction.deserialize(bytes)
            : {
                version: 0,
                serialize: function () {
                  return bytes;
                },
              };
        return Promise.resolve(provider.signTransaction(tx)).then(function (signed) {
          return toBytes(signed && typeof signed.serialize === "function" ? signed.serialize() : signed);
        });
      },
    };
  }

  function standardWallet(wallet) {
    var account = null;
    return {
      name: wallet.name || "your wallet",
      connect: function () {
        return Promise.resolve(wallet.features["standard:connect"].connect()).then(function (result) {
          account = (result && result.accounts && result.accounts[0]) || (wallet.accounts && wallet.accounts[0]) || null;
          if (!account) throw new Error("The wallet did not share an address.");
          return account.address;
        });
      },
      signMessage: function (bytes) {
        return Promise.resolve(wallet.features["solana:signMessage"].signMessage({ account: account, message: bytes })).then(function (out) {
          return toBytes(out[0].signature);
        });
      },
      signTransaction: function (bytes) {
        return Promise.resolve(wallet.features["solana:signTransaction"].signTransaction({ account: account, transaction: bytes, chain: "solana:mainnet" })).then(
          function (out) {
            return toBytes(out[0].signedTransaction);
          },
        );
      },
    };
  }

  // Wallet Standard: wallets announce themselves with an event, or answer ours.
  var announced = [];
  var registry = Object.freeze({
    register: function () {
      for (var i = 0; i < arguments.length; i++) if (announced.indexOf(arguments[i]) === -1) announced.push(arguments[i]);
      return function () {};
    },
  });
  try {
    window.addEventListener("wallet-standard:register-wallet", function (event) {
      try {
        if (typeof event.detail === "function") event.detail(registry);
      } catch (err) {
        /* a wallet that fails to register is simply not offered */
      }
    });
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry }));
  } catch (err) {
    /* very old webview: the injected providers below still work */
  }

  function usableStandardWallet() {
    for (var i = 0; i < announced.length; i++) {
      var w = announced[i];
      var f = w && w.features;
      var solana = (w.chains || []).some(function (chain) {
        return String(chain).indexOf("solana:") === 0;
      });
      if (solana && f && f["standard:connect"] && f["solana:signMessage"] && f["solana:signTransaction"]) return w;
    }
    return null;
  }

  function detect() {
    var phantom = window.phantom && window.phantom.solana;
    if (phantom && phantom.isPhantom) return injectedWallet(phantom, "Phantom");
    var solflare = window.solflare;
    if (solflare && (solflare.isSolflare || typeof solflare.signTransaction === "function")) return injectedWallet(solflare, "Solflare");
    var standard = usableStandardWallet();
    if (standard) return standardWallet(standard);
    var legacy = window.solana;
    if (legacy && typeof legacy.connect === "function" && typeof legacy.signTransaction === "function") {
      return injectedWallet(legacy, legacy.isPhantom ? "Phantom" : "your wallet");
    }
    return null;
  }

  /** Resolves with the wallet, or null when this browser has none. Wallet apps inject theirs a moment after load. */
  GG.findWallet = function (waitMs) {
    return new Promise(function (resolve) {
      var deadline = Date.now() + (waitMs || 2000);
      (function look() {
        var found = detect();
        if (found || Date.now() >= deadline) resolve(found);
        else window.setTimeout(look, 120);
      })();
    });
  };

  /** Links that reopen this exact page inside a wallet app's own browser. */
  GG.openInWalletLinks = function () {
    var page = encodeURIComponent(window.location.href);
    var ref = encodeURIComponent(window.location.origin);
    return {
      phantom: "https://phantom.com/ul/browse/" + page + "?ref=" + ref,
      solflare: "https://solflare.com/ul/v1/browse/" + page + "?ref=" + ref,
    };
  };

  /** True when the wallet said the user declined. Wallets use code 4001 for that. */
  GG.userDeclined = function (err) {
    if (!err) return false;
    var text = String(err.message || err).toLowerCase();
    return err.code === 4001 || text.indexOf("reject") !== -1 || text.indexOf("denied") !== -1 || text.indexOf("declin") !== -1 || text.indexOf("cancel") !== -1;
  };

  // --------------------------------------------------------------------- api

  /** Same-origin JSON call. Always resolves: { ok: true, ... } or { ok: false, error: { code, message, retry } }. */
  GG.api = function (method, path, body) {
    var options = {
      method: method,
      // The second header skips the interstitial page that free ngrok tunnels put in front of browser requests.
      headers: { accept: "application/json", "ngrok-skip-browser-warning": "1" },
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    };
    if (body !== undefined) {
      options.headers["content-type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    return window
      .fetch(path, options)
      .then(function (response) {
        return response.json().then(function (data) {
          if (data && typeof data === "object") return data;
          throw new Error("unexpected answer");
        });
      })
      .catch(function () {
        return { ok: false, error: { code: "network", message: "I couldn't reach Gecko Guard. Check your connection and try again.", retry: true } };
      });
  };

  // --------------------------------------------------------------------- dom

  /** Builds an element. Text always goes in as text, never as HTML. */
  GG.el = function (tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      var value = attrs[key];
      if (value === undefined || value === null || value === false) return;
      if (key === "text") node.textContent = value;
      else if (key === "onclick") node.addEventListener("click", value);
      else if (key === "class") node.className = value;
      else node.setAttribute(key, value === true ? "" : value);
    });
    (children || []).forEach(function (child) {
      if (child) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  };

  GG.render = function (children, busy) {
    var view = document.getElementById("view");
    while (view.firstChild) view.removeChild(view.firstChild);
    children.forEach(function (child) {
      if (child) view.appendChild(child);
    });
    view.setAttribute("aria-busy", busy ? "true" : "false");
  };

  GG.button = function (label, onclick, kind) {
    return GG.el("button", { type: "button", class: "btn" + (kind ? " " + kind : ""), text: label, onclick: onclick });
  };

  GG.linkButton = function (label, href, kind) {
    return GG.el("a", { class: "btn" + (kind ? " " + kind : ""), href: href, text: label, rel: "noopener noreferrer" });
  };

  GG.status = function (text, spinning) {
    return GG.el("div", { class: "status", role: "status" }, [spinning ? GG.el("span", { class: "spinner", "aria-hidden": "true" }) : null, GG.el("span", { text: text })]);
  };

  GG.notice = function (kind, paragraphs, items) {
    var nodes = paragraphs.map(function (text) {
      return GG.el("p", { text: text });
    });
    if (items && items.length) {
      nodes.push(
        GG.el(
          "ul",
          {},
          items.map(function (text) {
            return GG.el("li", { text: text });
          }),
        ),
      );
    }
    return GG.el("div", { class: "notice " + kind, role: kind === "error" || kind === "red" ? "alert" : null }, nodes);
  };

  /** The two buttons shown when this page was opened in an ordinary browser. */
  GG.openInWalletBlock = function () {
    var links = GG.openInWalletLinks();
    return GG.el("div", {}, [
      GG.notice("info", ["This page has to be opened inside your wallet app, so the wallet can show you what you are approving."]),
      GG.el("div", { class: "actions" }, [GG.linkButton("Open in Phantom", links.phantom), GG.linkButton("Open in Solflare", links.solflare, "secondary")]),
      GG.el("p", { class: "meta", text: "On a computer with a wallet extension, reload this page after unlocking the extension." }),
    ]);
  };

  GG.shortAddress = function (address) {
    return address && address.length > 12 ? address.slice(0, 4) + "…" + address.slice(-4) : address;
  };
})();
