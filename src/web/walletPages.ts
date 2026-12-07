import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response, type Router } from "express";
import { silentLogger, type Logger } from "../logger.js";
import { solscanTxUrl } from "../solana/constants.js";
import { orderFailureText, resultText, riskSummary, submitFailureText, tradeRows, tradeTitle } from "../trade/describe.js";
import type { OrderFailure, SubmitFailure, TradeService } from "../trade/service.js";
import type { TradePlan, TradeResult } from "../trade/types.js";
import type { ConnectFailure, WalletConnector } from "../wallet/connect.js";
import { isTokenShaped } from "../wallet/tickets.js";

/**
 * The two pages a wallet app opens, and the small JSON API behind them:
 *
 *   GET  /w/connect?t=…   prove a wallet is yours (sign a message)
 *   GET  /w/sign?t=…      approve one prepared trade (sign a transaction)
 *
 * The pages are static files from web/. They hold no data of their own: the
 * one-time token in the URL is the only thing that gives access to anything,
 * and everything shown is fetched with it. No cookies, no third-party scripts,
 * no analytics.
 */

/** web/ at the repository root, from src/web/ (tsx) and from dist/web/ (built) alike. */
export const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

const PAGES = { connect: "connect.html", sign: "sign.html" } as const;

const ASSETS: Record<string, { file: string; type: string; cache: string }> = {
  "app.css": { file: "app.css", type: "text/css; charset=utf-8", cache: "no-cache" },
  "wallet.js": { file: "wallet.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
  "connect.js": { file: "connect.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
  "sign.js": { file: "sign.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
  // The file name carries the version, so it can be cached for good.
  "vendor/solana-web3-1.99.0.iife.min.js": {
    file: join("vendor", "solana-web3-1.99.0.iife.min.js"),
    type: "text/javascript; charset=utf-8",
    cache: "public, max-age=31536000, immutable",
  },
};

/**
 * Only our own origin may supply scripts, styles or data, and the page may be
 * framed by no one. A wallet app adds its provider from outside the page, which
 * a page's policy does not govern.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeaders(strictCsp: boolean): Record<string, string> {
  return {
    ...(strictCsp ? { "Content-Security-Policy": CONTENT_SECURITY_POLICY } : {}),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    // The one-time token is in the page URL: it must never travel in a Referer header.
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "Strict-Transport-Security": "max-age=31536000",
    "X-Robots-Tag": "noindex, nofollow",
    "Cache-Control": "no-store",
  };
}

export interface WalletPagesOptions {
  connector: WalletConnector;
  trades: TradeService;
  /** Told when a trade is cancelled from the sign page, so the Telegram card can say so. */
  onCancelled?: (plan: TradePlan) => void | Promise<void>;
  /** Telegram bot username without the @, for the "Back to Telegram" links. */
  botUsername?: string | undefined;
  /** Turn the Content-Security-Policy off only to diagnose a wallet browser that fails to inject its provider. */
  strictCsp?: boolean;
  /** Where the static files are (tests). */
  webDir?: string;
  logger?: Logger;
}

const CONNECT_ERRORS: Record<ConnectFailure, { status: number; message: string }> = {
  unknown_link: { status: 404, message: "This connect link has expired or was already used. Send /wallet in Telegram for a new one." },
  bad_address: { status: 400, message: "The wallet did not give a valid Solana address." },
  bad_signature: { status: 400, message: "The signature did not match this wallet. Nothing was changed. Please try again." },
  too_many_attempts: { status: 429, message: "Too many failed attempts. Send /wallet in Telegram for a new link." },
};

const ORDER_STATUS: Record<OrderFailure, number> = {
  unknown_link: 404,
  already_used: 409,
  cancelled: 409,
  wrong_wallet: 403,
  risk_not_acknowledged: 403,
  too_many_quotes: 429,
  busy: 429,
  refused: 422,
};

const SUBMIT_STATUS: Record<SubmitFailure, number> = {
  unknown_link: 404,
  already_used: 409,
  cancelled: 409,
  no_order: 409,
  bad_transaction: 400,
  wrong_signer: 403,
  expired: 409,
};

function describe(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.replace(/bot\d+:[\w-]+/g, "bot<redacted>");
}

function field(body: unknown, name: string, maxLength: number): string | null {
  const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>)[name] : undefined;
  return typeof value === "string" && value !== "" && value.length <= maxLength ? value : null;
}

/** What the sign page shows for a trade result. Built from the same text the Telegram message uses. */
function resultJson(plan: TradePlan, result: TradeResult) {
  const text = resultText(plan, result);
  return {
    status: result.status,
    headline: text.headline,
    lines: text.lines,
    signature: result.signature,
    explorerUrl: result.signature ? solscanTxUrl(result.signature) : null,
  };
}

export function createWalletRouter(options: WalletPagesOptions): Router {
  const { connector, trades } = options;
  const logger = options.logger ?? silentLogger;
  const webDir = options.webDir ?? WEB_DIR;
  const bot = options.botUsername ? `https://telegram.me/${options.botUsername}` : null;
  const headers = securityHeaders(options.strictCsp ?? true);

  // Read once at start. A missing file is a broken install, reported now and on every request for it.
  const files = new Map<string, Buffer>();
  for (const file of [...Object.values(PAGES), ...Object.values(ASSETS).map((a) => a.file)]) {
    try {
      files.set(file, readFileSync(join(webDir, file)));
    } catch {
      logger.error(`wallet pages: ${file} is missing from the web/ folder, so the wallet pages cannot be served`);
    }
  }

  const router = express.Router();
  router.use((_req, res, next) => {
    res.set(headers);
    next();
  });

  const sendFile = (res: Response, file: string, type: string, cache?: string) => {
    const body = files.get(file);
    if (!body) {
      res.status(500).type("text/plain").send("This page is not installed correctly.");
      return;
    }
    if (cache) res.set("Cache-Control", cache);
    res.type(type).send(body);
  };

  router.get("/connect", (_req, res) => sendFile(res, PAGES.connect, "text/html; charset=utf-8"));
  router.get("/sign", (_req, res) => sendFile(res, PAGES.sign, "text/html; charset=utf-8"));
  router.get("/assets/*name", (req, res) => {
    const name = (req.params as { name?: string | string[] }).name;
    const asset = ASSETS[Array.isArray(name) ? name.join("/") : (name ?? "")];
    if (!asset) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    sendFile(res, asset.file, asset.type, asset.cache);
  });

  // ---------------------------------------------------------------- JSON API
  const api = express.Router();
  // Only JSON bodies are read. A cross-site form post has no JSON body, so it carries nothing.
  api.use(express.json({ limit: "16kb" }));

  const fail = (res: Response, status: number, code: string, message: string, retry = false) => {
    res.status(status).json({ ok: false, error: { code, message, retry }, bot });
  };
  const tokenOf = (res: Response, value: unknown): string | null => {
    if (isTokenShaped(value)) return value;
    fail(res, 404, "unknown_link", "This link has expired or was already used. Ask Gecko Guard again in Telegram.");
    return null;
  };
  const guarded = (where: string, handler: (req: Request, res: Response) => Promise<void> | void) => async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      logger.error(`wallet pages: ${where} failed`, { error: describe(err) });
      if (!res.headersSent) fail(res, 500, "server", "Something went wrong on Gecko Guard's side. Nothing was sent.", true);
    }
  };

  // --- connect ---------------------------------------------------------------
  api.get(
    "/connect",
    guarded("connect", (req, res) => {
      const token = tokenOf(res, req.query["t"]);
      if (!token) return;
      const pending = connector.describe(token);
      if (!pending) {
        fail(res, 404, "unknown_link", CONNECT_ERRORS.unknown_link.message);
        return;
      }
      res.json({ ok: true, chat: pending.label, expiresAt: new Date(pending.expiresAt).toISOString(), bot });
    }),
  );

  api.post(
    "/connect/challenge",
    guarded("challenge", (req, res) => {
      const token = tokenOf(res, field(req.body, "t", 128));
      if (!token) return;
      const challenge = connector.challenge(token, field(req.body, "account", 64) ?? "");
      if (!challenge.ok) {
        fail(res, CONNECT_ERRORS[challenge.reason].status, challenge.reason, CONNECT_ERRORS[challenge.reason].message);
        return;
      }
      res.json({ ok: true, message: challenge.message });
    }),
  );

  api.post(
    "/connect/verify",
    guarded("verify", async (req, res) => {
      const token = tokenOf(res, field(req.body, "t", 128));
      if (!token) return;
      const signatureText = field(req.body, "signature", 200) ?? "";
      const signature = /^[A-Za-z0-9+/]+=*$/.test(signatureText) ? Buffer.from(signatureText, "base64") : Buffer.alloc(0);
      const verified = await connector.verify(token, field(req.body, "account", 64) ?? "", signature);
      if (!verified.ok) {
        fail(res, CONNECT_ERRORS[verified.reason].status, verified.reason, CONNECT_ERRORS[verified.reason].message, verified.reason === "bad_signature");
        return;
      }
      logger.info("wallet: connected and verified");
      res.json({ ok: true, address: verified.link.address, bot });
    }),
  );

  // --- trade -----------------------------------------------------------------
  api.get(
    "/trade",
    guarded("trade", (req, res) => {
      const token = tokenOf(res, req.query["t"]);
      if (!token) return;
      const plan = trades.byToken(token);
      if (!plan) {
        fail(res, 404, "unknown_link", orderFailureText("unknown_link", null, undefined, trades.limits));
        return;
      }
      const risk = riskSummary(plan);
      res.json({
        ok: true,
        status: plan.status,
        side: plan.side,
        title: tradeTitle(plan),
        lead: `A swap of ${plan.input.symbol} for ${plan.output.symbol} through Jupiter. These are the numbers from your trade card.`,
        rows: tradeRows(plan),
        risk: risk && plan.risk ? { level: plan.risk.verdict, label: risk.label, headline: risk.headline, concerns: risk.concerns } : null,
        token: { symbol: plan.target.symbol, name: plan.target.name, mint: plan.target.mint },
        wallet: plan.wallet,
        needsRiskAck: plan.riskAckRequired && !plan.riskAcked,
        expiresAt: new Date(plan.expiresAt).toISOString(),
        result: plan.result ? resultJson(plan, plan.result) : null,
        bot,
      });
    }),
  );

  api.post(
    "/trade/order",
    guarded("order", async (req, res) => {
      const token = tokenOf(res, field(req.body, "t", 128));
      if (!token) return;
      const outcome = await trades.order(token, field(req.body, "account", 64) ?? "");
      if (!outcome.ok) {
        // A refusal for lack of funds or a moved market can be retried; a dead link cannot.
        const retry = outcome.code === "refused" || outcome.code === "busy";
        fail(res, ORDER_STATUS[outcome.code], outcome.code, orderFailureText(outcome.code, outcome.plan, outcome.refusal, trades.limits), retry);
        return;
      }
      const { plan, quote } = outcome;
      const fresh = tradeRows(plan, quote);
      const before = tradeRows(plan);
      res.json({
        ok: true,
        transaction: outcome.transaction,
        rows: fresh,
        moved: outcome.moved,
        movedNote: outcome.moved
          ? `The price has moved since the trade card was made. You would now receive about ${fresh[1]?.value ?? "less"}, down from ${before[1]?.value ?? "the amount on the card"}.`
          : null,
      });
    }),
  );

  api.post(
    "/trade/submit",
    guarded("submit", async (req, res) => {
      const token = tokenOf(res, field(req.body, "t", 128));
      if (!token) return;
      const outcome = await trades.submit(token, field(req.body, "signedTransaction", 8_192) ?? "");
      if (!outcome.ok) {
        fail(res, SUBMIT_STATUS[outcome.code], outcome.code, submitFailureText(outcome.code, outcome.plan), outcome.code === "expired" || outcome.code === "no_order");
        return;
      }
      res.json({ ok: true, result: resultJson(outcome.plan, outcome.result) });
    }),
  );

  api.post(
    "/trade/cancel",
    guarded("cancel", async (req, res) => {
      const token = tokenOf(res, field(req.body, "t", 128));
      if (!token) return;
      const plan = trades.cancelByToken(token);
      if (plan) await Promise.resolve(options.onCancelled?.(plan)).catch((err: unknown) => logger.debug("wallet pages: cancel notice failed", { error: describe(err) }));
      res.json({ ok: true, cancelled: plan !== null });
    }),
  );

  api.use((_req, res) => fail(res, 404, "not_found", "Not found"));
  // A body that is not valid JSON, or is too large.
  api.use((err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    logger.debug("wallet pages: bad request body", { error: describe(err) });
    if (!res.headersSent) fail(res, 400, "bad_request", "That request could not be read.");
  });

  router.use("/api", api);
  router.use((_req, res) => {
    res.status(404).type("text/plain").send("Not found");
  });
  return router;
}
