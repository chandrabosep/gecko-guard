import type { IncomingHttpHeaders, Server } from "node:http";
import { fileURLToPath } from "node:url";
import type { Skill } from "ask-sdk-core";
import { ExpressAdapter } from "ask-sdk-express-adapter";
import express, { type Express, type Router } from "express";
import { TELEGRAM_ASSETS_PATH } from "./bot/banner.js";
import { silentLogger, type Logger } from "./logger.js";

/**
 * The HTTP side of the process: `POST /alexa` for the Alexa skill,
 * `GET /healthz` for the host, the pictures the Alexa cards show under
 * `/assets/alexa`, the banners above Telegram messages under
 * `/assets/telegram`, and, when wallets are switched on, the connect and sign
 * pages under `/w` that a wallet app opens. Telegram does not come through
 * here; the bot uses long polling.
 */

/** Pictures an Alexa device loads for a card (src/alexa/apl.ts). */
export const ALEXA_ASSETS_DIR = fileURLToPath(new URL("../web/alexa/", import.meta.url));
export const ALEXA_ASSETS_PATH = "/assets/alexa";

/** Banner pictures Telegram loads as a message's preview (src/bot/banner.ts). */
export const TELEGRAM_ASSETS_DIR = fileURLToPath(new URL("../web/telegram/", import.meta.url));

export interface HttpAppOptions {
  skill: Skill;
  /**
   * Check that each request is signed by Alexa and is recent (within 150 s).
   * Amazon requires this of any self-hosted skill. Turn it off only to post
   * hand-made requests at a local server.
   */
  verifySignature: boolean;
  /** When set, a request for any other skill is refused with 400. */
  skillId?: string | undefined;
  /** The wallet connect and sign pages with their API (src/web/walletPages.ts), mounted at /w. */
  walletPages?: Router | null;
  /** Folder served at /assets/alexa. Defaults to web/alexa. */
  alexaAssetsDir?: string;
  /** Folder served at /assets/telegram. Defaults to web/telegram. */
  telegramAssetsDir?: string;
  logger?: Logger;
}

/** The adapter turns a verifier that throws into `400 Bad Request`. */
function skillIdVerifier(skillId: string) {
  return {
    async verify(body: string, _headers?: IncomingHttpHeaders): Promise<void> {
      let applicationId: unknown;
      try {
        const envelope = JSON.parse(body) as { context?: { System?: { application?: { applicationId?: unknown } } } };
        applicationId = envelope.context?.System?.application?.applicationId;
      } catch {
        throw new Error("request body is not JSON");
      }
      if (applicationId !== skillId) throw new Error("request is addressed to a different skill");
    },
  };
}

export function createHttpApp(options: HttpAppOptions): Express {
  const logger = options.logger ?? silentLogger;
  const app = express();
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // A device with a screen fetches these itself, and the simulator fetches them from a browser.
  app.use(
    ALEXA_ASSETS_PATH,
    express.static(options.alexaAssetsDir ?? ALEXA_ASSETS_DIR, {
      index: false,
      maxAge: "1d",
      setHeaders: (res) => res.setHeader("Access-Control-Allow-Origin", "*"),
    }),
  );

  // Telegram's servers fetch these once to build a message's preview.
  app.use(TELEGRAM_ASSETS_PATH, express.static(options.telegramAssetsDir ?? TELEGRAM_ASSETS_DIR, { index: false, maxAge: "1d" }));

  // Mounted on its own path with its own JSON parser, so nothing here touches the body of an Alexa request.
  if (options.walletPages) app.use("/w", options.walletPages);

  // No body parser may run before the adapter: it verifies the signature over the raw body.
  const verifiers = options.skillId ? [skillIdVerifier(options.skillId)] : [];
  const adapter = new ExpressAdapter(options.skill, options.verifySignature, options.verifySignature, verifiers);
  app.post(
    "/alexa",
    (_req, res, next) => {
      res.on("finish", () => {
        if (res.statusCode >= 400) logger.warn("alexa: request refused", { status: res.statusCode });
      });
      next();
    },
    ...adapter.getRequestHandlers(),
  );

  return app;
}

/**
 * Starts listening. Resolves once the port is open and rejects if it cannot be
 * opened (Express 5 hands a listen error to the callback instead of throwing).
 */
export function listen(app: Express, port: number, host?: string): Promise<Server> {
  return new Promise<Server>((resolve, reject) => {
    const onListening = (err?: Error) => {
      if (err) reject(err);
      else resolve(server);
    };
    const server: Server = host === undefined ? app.listen(port, onListening) : app.listen(port, host, onListening);
  });
}
