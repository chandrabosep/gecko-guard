import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createAlexaSkill } from "../src/alexa/skill.js";
import { AccountLinker, MemoryLinkStore } from "../src/linking/index.js";
import { createHttpApp, listen, type HttpAppOptions } from "../src/server.js";
import { intentRequest, launchRequest, TEST_SKILL_ID } from "./helpers/alexa.js";

/**
 * The Express app over real HTTP on a random local port. Signature
 * verification is switched off where a request is expected to get through:
 * only Alexa can produce a valid signature.
 */

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

function skill(skillId?: string) {
  return createAlexaSkill({
    guard: {
      lookup: async () => ({ kind: "empty" as const }),
      explain: async () => {
        throw new Error("not used");
      },
    },
    linker: new AccountLinker(new MemoryLinkStore()),
    phone: {
      sendReport: async () => undefined,
      sendNotFound: async () => undefined,
      sendProblem: async () => undefined,
      sendAnswer: async () => undefined,
      sendTradeProposal: async () => undefined,
    },
    skillId,
  });
}

async function start(options: Partial<HttpAppOptions> & { verifySignature: boolean }): Promise<string> {
  const server = await listen(createHttpApp({ skill: skill(options.skillId), ...options }), 0, "127.0.0.1");
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function post(base: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/alexa`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("HTTP server", () => {
  it("GET /healthz answers ok", async () => {
    const base = await start({ verifySignature: true });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("serves the pictures the Alexa cards show, to any origin", async () => {
    const base = await start({ verifySignature: true });
    for (const [file, type] of [["gecko.png", "image/png"], ["hero.jpg", "image/jpeg"]] as const) {
      const res = await fetch(`${base}/assets/alexa/${file}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(type);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1_000);
    }
    expect((await fetch(`${base}/assets/alexa/nope.png`)).status).toBe(404);
    expect((await fetch(`${base}/assets/alexa/..%2f..%2fpackage.json`)).status).not.toBe(200);
  });

  it("serves the banners above Telegram messages", async () => {
    const base = await start({ verifySignature: true });
    const res = await fetch(`${base}/assets/telegram/banner-welcome.jpg?v=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(10_000);
    expect((await fetch(`${base}/assets/telegram/nope.jpg`)).status).toBe(404);
  });

  it("serves the website at /, its privacy page, and its pictures", async () => {
    const base = await start({ verifySignature: true });
    const home = await fetch(`${base}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(home.headers.get("cache-control")).toBe("no-cache");
    const html = await home.text();
    expect(html).toContain("<title>Gecko Guard");
    expect(html).toContain("Powered by Coingecko API");

    const privacy = await fetch(`${base}/privacy`);
    expect(privacy.status).toBe(200);
    expect(await privacy.text()).toContain("<h1>Privacy</h1>");

    // Every picture the page names is there to be loaded.
    const pictures = [...new Set(html.match(/\/site\/img\/[\w-]+\.webp/g))];
    expect(pictures.length).toBeGreaterThanOrEqual(3);
    for (const picture of pictures) {
      const res = await fetch(`${base}${picture}`);
      expect(res.status, picture).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/webp");
    }
    // The colours and fonts both pages share.
    const tokens = await fetch(`${base}/site/tokens.css`);
    expect(tokens.status).toBe(200);
    expect(tokens.headers.get("content-type")).toContain("text/css");
    expect(await tokens.text()).toContain("--color-accent");
    expect((await fetch(`${base}/site/nope.webp`)).status).toBe(404);
  });

  it("POST /alexa runs the skill and returns a response envelope (verification off)", async () => {
    const base = await start({ verifySignature: false });
    const res = await post(base, launchRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string; response: { outputSpeech: { ssml: string }; shouldEndSession?: boolean } };
    expect(body.version).toBe("1.0");
    expect(body.response.outputSpeech.ssml).toContain("Welcome to Gecko Guard.");
  });

  it("an intent goes through the same route", async () => {
    const base = await start({ verifySignature: false });
    const res = await post(base, intentRequest("AMAZON.HelpIntent"));
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("not financial advice");
  });

  it("with verification on (the default), an unsigned request gets 400 and never reaches the skill", async () => {
    const base = await start({ verifySignature: true });
    const res = await post(base, launchRequest());
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("Welcome");
  });

  it("with verification on, a forged signature gets 400", async () => {
    const base = await start({ verifySignature: true });
    const res = await post(base, launchRequest(), {
      signaturecertchainurl: "https://evil.example.com/echo.api/echo-api-cert.pem",
      "signature-256": Buffer.from("not a signature").toString("base64"),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a request addressed to another skill with 400, even with signature checks off", async () => {
    const base = await start({ verifySignature: false, skillId: TEST_SKILL_ID });
    expect((await post(base, launchRequest())).status).toBe(200);
    const res = await post(base, launchRequest({ skillId: "amzn1.ask.skill.someone-elses" }));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("Welcome");
  });

  it("a body that is not JSON is refused, not crashed on", async () => {
    const base = await start({ verifySignature: false, skillId: TEST_SKILL_ID });
    const res = await post(base, "definitely not json");
    expect(res.status).toBe(400);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it("reports a port that is already taken instead of pretending to listen", async () => {
    const base = await start({ verifySignature: true });
    const port = Number(new URL(base).port);
    const second = createHttpApp({ skill: skill(), verifySignature: true });
    await expect(listen(second, port, "127.0.0.1")).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("GET /alexa and unknown paths are 404", async () => {
    const base = await start({ verifySignature: false });
    expect((await fetch(`${base}/alexa`)).status).toBe(404);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/site/`)).status).toBe(404);
    expect((await fetch(`${base}/.env`)).status).toBe(404);
  });
});
