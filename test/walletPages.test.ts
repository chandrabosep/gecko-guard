import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createAlexaSkill } from "../src/alexa/skill.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { createHttpApp, listen } from "../src/server.js";
import type { TradePlan } from "../src/trade/types.js";
import { CONTENT_SECURITY_POLICY, createWalletRouter, WEB_DIR } from "../src/web/walletPages.js";
import { fromBase64, signTransaction, testWallet, toBase64 } from "./helpers/solana.js";
import { TEST_CHAT, tradingStack, type TradingStackOptions } from "./helpers/trading.js";

/**
 * The connect and sign pages and their JSON API, over real HTTP on a random
 * local port. The "wallet" is a test keypair doing what the page's script does
 * with a real wallet: fetch, sign, post back.
 */

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function start(options: TradingStackOptions & { strictCsp?: boolean } = {}) {
  const stack = tradingStack(options);
  await stack.ready;
  stack.desk.attach(stack.api);
  const cancelled: TradePlan[] = [];
  const app = express();
  app.disable("x-powered-by");
  app.use(
    "/w",
    createWalletRouter({
      connector: stack.connector!,
      trades: stack.trades!,
      onCancelled: (plan) => void cancelled.push(plan),
      botUsername: "gecko_guard_test_bot",
      ...(options.strictCsp === undefined ? {} : { strictCsp: options.strictCsp }),
    }),
  );
  const server = await listen(app, 0, "127.0.0.1");
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string) => fetch(`${base}${path}`);
  const post = (path: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    fetch(`${base}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  const json = async (res: Response) => (await res.json()) as Record<string, any>;
  return { ...stack, base, get, post, json, cancelled };
}

describe("the pages themselves", () => {
  it("serves both pages as HTML with strict security headers and nothing cached", async () => {
    const h = await start();
    for (const page of ["/w/connect?t=abc", "/w/sign?t=abc"]) {
      const res = await h.get(page);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      // The token is in the URL, so it must never leave in a Referer header.
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-robots-tag")).toContain("noindex");
      expect(res.headers.get("x-powered-by")).toBeNull();
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("the policy allows our own origin and nothing else: no inline script, no other host", () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-inline|unsafe-eval|https?:|\*/);
  });

  it("the HTML keeps to that policy: every script and stylesheet is ours, nothing inline, no trackers", () => {
    for (const file of ["connect.html", "sign.html"]) {
      const html = readFileSync(join(WEB_DIR, file), "utf8");
      const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
      expect(scripts.length).toBeGreaterThan(0);
      for (const [, attrs, body] of scripts) {
        expect(attrs).toMatch(/src="\/w\/assets\/[\w./-]+"/);
        expect((body ?? "").trim()).toBe("");
      }
      expect(html).not.toMatch(/\son\w+=|style="|<style/i);
      expect(html.match(/(?:src|href)="(https?:)?\/\/[^"]+"/g)).toBeNull();
      expect(html).not.toMatch(/google|analytics|gtag|facebook|segment|sentry|hotjar/i);
      expect(html).toContain("Data: Coingecko · Swaps: Jupiter");
      expect(html).toContain('<html lang="en">');
      expect(html).toContain('name="viewport"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain("<noscript>");
    }
    // Only the sign page needs the transaction library, and it comes from us.
    expect(readFileSync(join(WEB_DIR, "sign.html"), "utf8")).toContain('src="/w/assets/vendor/solana-web3-1.99.0.iife.min.js"');
    expect(readFileSync(join(WEB_DIR, "connect.html"), "utf8")).not.toContain("solana-web3");
  });

  it("the page scripts talk only to our own API and never build HTML from data", () => {
    for (const file of ["wallet.js", "connect.js", "sign.js"]) {
      const js = readFileSync(join(WEB_DIR, file), "utf8");
      expect(js, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      expect(js, file).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
      for (const url of js.match(/https?:\/\/[^\s"'`]+/g) ?? []) expect(url, file).toMatch(/^https:\/\/(phantom\.com\/ul\/browse\/|solflare\.com\/ul\/v1\/browse\/)$/);
    }
    const sign = readFileSync(join(WEB_DIR, "sign.js"), "utf8");
    // Sign only: the page never asks a wallet to send, and never touches a key.
    expect(sign).toContain("signTransaction");
    expect(readFileSync(join(WEB_DIR, "wallet.js"), "utf8")).not.toMatch(/signAndSendTransaction|secretKey|privateKey|mnemonic/);
  });

  it("serves its assets with the right types, and nothing outside the list", async () => {
    const h = await start();
    for (const [path, type] of [
      ["/w/assets/app.css", "text/css; charset=utf-8"],
      ["/w/assets/wallet.js", "text/javascript; charset=utf-8"],
      ["/w/assets/connect.js", "text/javascript; charset=utf-8"],
      ["/w/assets/sign.js", "text/javascript; charset=utf-8"],
      ["/w/assets/vendor/solana-web3-1.99.0.iife.min.js", "text/javascript; charset=utf-8"],
    ] as const) {
      const res = await h.get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toBe(type);
      expect(res.headers.get("content-security-policy"), path).toBe(CONTENT_SECURITY_POLICY);
    }
    const vendor = await (await h.get("/w/assets/vendor/solana-web3-1.99.0.iife.min.js")).text();
    expect(vendor.startsWith("var solanaWeb3=")).toBe(true);
    for (const path of ["/w/assets/../../package.json", "/w/assets/%2e%2e/%2e%2e/.env", "/w/assets/secret.js", "/w/.env", "/w/nothing"]) {
      expect((await h.get(path)).status, path).toBe(404);
    }
  });

  it("the policy can be switched off for diagnosis, and only the policy", async () => {
    const h = await start({ strictCsp: false });
    const res = await h.get("/w/sign?t=abc");
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("is mounted next to the Alexa endpoint without touching it", async () => {
    const stack = tradingStack();
    const skill = createAlexaSkill({
      guard: { lookup: async () => ({ kind: "empty" as const }), explain: async () => Promise.reject(new Error("not used")) },
      linker: new AccountLinker(new MemoryLinkStore()),
      phone: { sendReport: async () => undefined, sendNotFound: async () => undefined, sendProblem: async () => undefined, sendAnswer: async () => undefined, sendTradeProposal: async () => undefined },
    });
    const walletPages = createWalletRouter({ connector: stack.connector!, trades: stack.trades! });
    const server = await listen(createHttpApp({ skill, verifySignature: true, walletPages }), 0, "127.0.0.1");
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await fetch(`${base}/w/connect`)).status).toBe(200);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    // Alexa requests are still verified: an unsigned one is refused.
    expect((await fetch(`${base}/alexa`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);
  });
});

describe("connect API: sign a message to prove the wallet is yours", () => {
  it("links the wallet when the signature over the server's own message is valid", async () => {
    const h = await start({ wallet: "none" });
    const wallet = testWallet();
    const { token } = h.connector!.start(TEST_CHAT, "@ada");

    const info = await h.json(await h.get(`/w/api/connect?t=${token}`));
    expect(info).toMatchObject({ ok: true, chat: "@ada", bot: "https://telegram.me/gecko_guard_test_bot" });

    const challenge = await h.json(await h.post("/w/api/connect/challenge", { t: token, account: wallet.address }));
    expect(challenge["ok"]).toBe(true);
    expect(challenge["message"]).toContain(`Wallet: ${wallet.address}`);
    expect(challenge["message"]).toContain("This is not a transaction.");
    expect(challenge["message"]).toContain("Site: gecko.example");

    const signature = toBase64(wallet.sign(new TextEncoder().encode(challenge["message"])));
    const verified = await h.post("/w/api/connect/verify", { t: token, account: wallet.address, signature });
    expect(verified.status).toBe(200);
    expect(await h.json(verified)).toEqual({ ok: true, address: wallet.address, bot: "https://telegram.me/gecko_guard_test_bot" });
    expect(await h.wallets.get(TEST_CHAT)).toMatchObject({ address: wallet.address, mode: "signed" });

    // The link is used up.
    expect((await h.get(`/w/api/connect?t=${token}`)).status).toBe(404);
    expect((await h.post("/w/api/connect/verify", { t: token, account: wallet.address, signature })).status).toBe(404);
  });

  it("refuses a wrong signature, a foreign address and a made-up token, and changes nothing", async () => {
    const h = await start({ wallet: "none" });
    const wallet = testWallet();
    const attacker = testWallet();
    const { token } = h.connector!.start(TEST_CHAT, "@ada");
    const challenge = await h.json(await h.post("/w/api/connect/challenge", { t: token, account: wallet.address }));
    const forged = toBase64(attacker.sign(new TextEncoder().encode(challenge["message"])));

    const bad = await h.post("/w/api/connect/verify", { t: token, account: wallet.address, signature: forged });
    expect(bad.status).toBe(400);
    expect(await h.json(bad)).toMatchObject({ ok: false, error: { code: "bad_signature", retry: true } });
    expect((await h.post("/w/api/connect/verify", { t: token, account: wallet.address, signature: "not base64 !!" })).status).toBe(400);
    expect((await h.post("/w/api/connect/verify", { t: token, account: "nope", signature: forged })).status).toBe(400);
    expect((await h.post("/w/api/connect/challenge", { t: "A".repeat(43), account: wallet.address })).status).toBe(404);
    expect((await h.get("/w/api/connect?t=<script>")).status).toBe(404);
    expect((await h.get("/w/api/connect")).status).toBe(404);
    expect(await h.wallets.get(TEST_CHAT)).toBeNull();
  });

  it("reads JSON bodies only, so a cross-site form post carries nothing", async () => {
    const h = await start({ wallet: "none" });
    const wallet = testWallet();
    const { token } = h.connector!.start(TEST_CHAT, "@ada");
    const form = await h.post("/w/api/connect/challenge", `t=${token}&account=${wallet.address}`, { "content-type": "application/x-www-form-urlencoded" });
    expect(form.status).toBe(404);
    const text = await h.post("/w/api/connect/challenge", JSON.stringify({ t: token, account: wallet.address }), { "content-type": "text/plain" });
    expect(text.status).toBe(404);
    expect((await h.post("/w/api/connect/challenge", "{ not json", { "content-type": "application/json" })).status).toBe(400);
    expect((await h.post("/w/api/connect/challenge", JSON.stringify({ t: token, pad: "x".repeat(20_000) }))).status).toBe(400);
    // No CORS headers are sent: other origins cannot read anything.
    expect((await h.get(`/w/api/connect?t=${token}`)).headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("trade API: summary, fresh order, signed transaction, result", () => {
  async function withCard(options: TradingStackOptions = {}, token = "BONK") {
    const h = await start(options);
    const prepared = await h.trades!.prepare(TEST_CHAT, { side: "buy", token, amount: 5, unit: "USD" });
    if (prepared.kind !== "card") throw new Error(`no card: ${prepared.kind}`);
    return { ...h, plan: prepared.plan };
  }

  it("shows the same summary as the Telegram card", async () => {
    const h = await withCard();
    const res = await h.get(`/w/api/trade?t=${h.plan.token}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await h.json(res);
    expect(body).toMatchObject({
      ok: true,
      status: "pending",
      side: "buy",
      title: "Buy BONK",
      wallet: h.wallet.address,
      needsRiskAck: false,
      result: null,
      token: { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
      risk: { level: "green", label: "Looks okay" },
    });
    expect(body["rows"][0]).toMatchObject({ label: "You pay", note: "$5 at 1 SOL = $56.60 (Coingecko rate)" });
    expect(body["rows"].map((r: { label: string }) => r.label)).toEqual(["You pay", "You receive (estimate)", "At the very least", "Value", "Price impact", "Jupiter fee", "Network fee"]);
    // The summary carries no transaction and no secret beyond what the page already has.
    expect(JSON.stringify(body)).not.toContain(h.unsigned.slice(0, 40));
    expect(JSON.stringify(body)).not.toContain(h.plan.id);
  });

  it("the whole approval: fresh order for the wallet, wallet signs, Jupiter lands it, the chat is told", async () => {
    const h = await withCard();
    const order = await h.json(await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address }));
    expect(order).toMatchObject({ ok: true, moved: false, movedNote: null });
    expect(order["transaction"]).toBe(h.unsigned);
    // The order was fetched at this moment, for this wallet, for the amount on the card.
    expect(h.calls.orders.at(-1)).toMatchObject({ taker: h.wallet.address, amount: h.plan.amountRaw });

    const signed = toBase64(signTransaction(fromBase64(order["transaction"]), h.wallet));
    const submitted = await h.post("/w/api/trade/submit", { t: h.plan.token, signedTransaction: signed });
    expect(submitted.status).toBe(200);
    expect(await h.json(submitted)).toEqual({
      ok: true,
      result: {
        status: "success",
        headline: "Buy BONK: done",
        lines: ["You paid 0.01 SOL and received 320,000 BONK."],
        signature: "JupSig11111111111111111111111111111111111111",
        explorerUrl: "https://solscan.io/tx/JupSig11111111111111111111111111111111111111",
      },
    });
    expect(h.calls.executes).toEqual([{ signedTransaction: signed, requestId: "req-2" }]);

    // The bot posted the result.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.sent.at(-1)?.text).toContain("✅ <b>Buy BONK: done</b>");

    // One link, one trade: everything after that is refused, and the page can still show what happened.
    expect((await h.post("/w/api/trade/submit", { t: h.plan.token, signedTransaction: signed })).status).toBe(409);
    expect((await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address })).status).toBe(409);
    const again = await h.json(await h.get(`/w/api/trade?t=${h.plan.token}`));
    expect(again).toMatchObject({ status: "done", result: { status: "success" } });
    expect(h.calls.executes).toHaveLength(1);
  });

  it("gives the transaction to no wallet but the one the card was made for", async () => {
    const h = await withCard();
    const other = testWallet();
    const res = await h.post("/w/api/trade/order", { t: h.plan.token, account: other.address });
    expect(res.status).toBe(403);
    const body = await h.json(res);
    expect(body).toMatchObject({ ok: false, error: { code: "wrong_wallet", retry: false } });
    expect(body["error"]["message"]).toContain("was prepared for wallet");
    expect(JSON.stringify(body)).not.toContain(h.unsigned.slice(0, 40));
  });

  it("refuses a transaction that the card's wallet did not sign", async () => {
    const h = await withCard();
    await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address });
    const thief = testWallet();
    const forged = toBase64(signTransaction(fromBase64(h.unsigned), thief));
    const res = await h.post("/w/api/trade/submit", { t: h.plan.token, signedTransaction: forged });
    expect(res.status).toBe(403);
    expect(await h.json(res)).toMatchObject({ ok: false, error: { code: "wrong_signer" } });
    expect((await h.post("/w/api/trade/submit", { t: h.plan.token, signedTransaction: "AAAA" })).status).toBe(400);
    expect((await h.post("/w/api/trade/submit", { t: h.plan.token })).status).toBe(400);
    expect(h.calls.executes).toEqual([]);
  });

  it("a high-risk buy gets no transaction until the warning was acknowledged in Telegram", async () => {
    const h = await withCard({}, "RUGX");
    const summary = await h.json(await h.get(`/w/api/trade?t=${h.plan.token}`));
    expect(summary).toMatchObject({ needsRiskAck: true, risk: { level: "red", label: "High risk" } });
    expect(summary["risk"]["concerns"].length).toBeGreaterThan(0);

    const blocked = await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address });
    expect(blocked.status).toBe(403);
    expect(await h.json(blocked)).toMatchObject({ ok: false, error: { code: "risk_not_acknowledged" } });

    await h.desk.acknowledgeRisk(TEST_CHAT, h.plan.id);
    expect((await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address })).status).toBe(200);
  });

  it("tells the page when the price has moved since the card", async () => {
    const h = await withCard({ orderWith: (_p, call) => ({ outAmount: call === 1 ? 32_897_666_133n : 30_000_000_000n, minOutAmount: null }) });
    const order = await h.json(await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address }));
    expect(order["moved"]).toBe(true);
    expect(order["movedNote"]).toBe("The price has moved since the trade card was made. You would now receive about 300,000 BONK, down from 328,976 BONK.");
    expect(order["rows"][1]).toMatchObject({ label: "You receive (estimate)", value: "300,000 BONK" });
  });

  it("a refusal at approval time is explained and can be retried", async () => {
    const h = await withCard({ orderWith: (_p, call) => (call === 1 ? {} : { transaction: null, errorCode: 1, errorMessage: "Insufficient funds" }) });
    const res = await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address });
    expect(res.status).toBe(422);
    expect(await h.json(res)).toEqual({
      ok: false,
      error: { code: "refused", message: "Your wallet doesn't have enough SOL for this trade. Nothing was sent.", retry: true },
      bot: "https://telegram.me/gecko_guard_test_bot",
    });
  });

  it("cancel from the page closes the trade and tells the bot", async () => {
    const h = await withCard();
    expect(await h.json(await h.post("/w/api/trade/cancel", { t: h.plan.token }))).toEqual({ ok: true, cancelled: true });
    expect(h.cancelled).toEqual([h.plan]);
    expect(await h.json(await h.post("/w/api/trade/cancel", { t: h.plan.token }))).toEqual({ ok: true, cancelled: false });
    expect((await h.post("/w/api/trade/order", { t: h.plan.token, account: h.wallet.address })).status).toBe(409);
    expect(await h.json(await h.get(`/w/api/trade?t=${h.plan.token}`))).toMatchObject({ status: "cancelled" });
  });

  it("an unknown or malformed token gets the same answer everywhere", async () => {
    const h = await withCard();
    for (const res of [
      await h.get("/w/api/trade?t=" + "B".repeat(43)),
      await h.get("/w/api/trade"),
      await h.post("/w/api/trade/order", { t: "B".repeat(43), account: h.wallet.address }),
      await h.post("/w/api/trade/submit", { t: 12345, signedTransaction: "AAAA" }),
      await h.post("/w/api/trade/cancel", {}),
    ]) {
      expect(res.status).toBe(404);
      expect(await h.json(res)).toMatchObject({ ok: false, error: { code: "unknown_link" } });
    }
    expect((await h.get("/w/api/unknown")).status).toBe(404);
  });
});
