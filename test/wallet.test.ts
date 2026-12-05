import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatLabel, CONNECT_TTL_MS, connectMessage, WalletConnector } from "../src/wallet/connect.js";
import { browseLink, walletPageUrl } from "../src/wallet/links.js";
import { JsonFileWalletStore, MemoryWalletStore, WALLETS_FILE_NAME, type WalletLink } from "../src/wallet/store.js";
import { isTokenShaped, randomUrlToken, TicketBook } from "../src/wallet/tickets.js";
import { testWallet } from "./helpers/solana.js";

const BASE = "https://gecko.example";
const CHAT = 7;

function clock(start = 1_800_000_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("one-time tokens", () => {
  it("are long, random and URL-safe", () => {
    const tokens = new Set(Array.from({ length: 200 }, randomUrlToken));
    expect(tokens.size).toBe(200);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(isTokenShaped(token)).toBe(true);
    }
    for (const bad of ["", "short", "has space in it but is long enough", "<script>alert(1)</script>aaaaaaaa", 42, null, undefined, ["a"]]) expect(isTokenShaped(bad)).toBe(false);
  });

  it("work once: the second use gets nothing", () => {
    const book = new TicketBook<string>({ ttlMs: 60_000 });
    const { token } = book.issue("payload");
    expect(book.peek(token)?.value).toBe("payload");
    expect(book.peek(token)?.value).toBe("payload"); // looking does not use it up
    expect(book.consume(token)).toBe("payload");
    expect(book.consume(token)).toBeNull();
    expect(book.peek(token)).toBeNull();
  });

  it("expire after their time", () => {
    const time = clock();
    const book = new TicketBook<string>({ ttlMs: 60_000, now: time.now });
    const { token, expiresAt } = book.issue("payload");
    expect(expiresAt).toBe(time.now() + 60_000);
    time.advance(59_999);
    expect(book.peek(token)).not.toBeNull();
    time.advance(1);
    expect(book.peek(token)).toBeNull();
    expect(book.consume(token)).toBeNull();
  });

  it("an unknown token gets nothing, and old tickets are dropped when the book is full", () => {
    const book = new TicketBook<number>({ ttlMs: 60_000, maxTickets: 3 });
    expect(book.peek("nope")).toBeNull();
    const tokens = [1, 2, 3, 4].map((n) => book.issue(n).token);
    expect(book.size).toBe(3);
    expect(book.peek(tokens[0]!)).toBeNull();
    expect(book.peek(tokens[3]!)?.value).toBe(4);
    book.revokeWhere((n) => n === 4);
    expect(book.peek(tokens[3]!)).toBeNull();
  });
});

describe("wallet deep links", () => {
  it("wrap our page in each wallet's browse link, as plain https", () => {
    const page = walletPageUrl(BASE, "sign", "abc_DEF-123");
    expect(page).toBe("https://gecko.example/w/sign?t=abc_DEF-123");
    expect(browseLink("phantom", page, BASE)).toBe("https://phantom.com/ul/browse/https%3A%2F%2Fgecko.example%2Fw%2Fsign%3Ft%3Dabc_DEF-123?ref=https%3A%2F%2Fgecko.example");
    expect(browseLink("solflare", page, BASE)).toBe("https://solflare.com/ul/v1/browse/https%3A%2F%2Fgecko.example%2Fw%2Fsign%3Ft%3Dabc_DEF-123?ref=https%3A%2F%2Fgecko.example");
    expect(walletPageUrl(`${BASE}/`, "connect", "t")).toBe("https://gecko.example/w/connect?t=t");
  });
});

describe("connecting a wallet (sign a message)", () => {
  function setup(time = clock()) {
    const store = new MemoryWalletStore();
    const connected: WalletLink[] = [];
    const connector = new WalletConnector({ store, publicBaseUrl: BASE, now: time.now, onConnected: (link) => void connected.push(link) });
    return { store, connector, connected, time };
  }
  const signChallenge = (connector: WalletConnector, token: string, wallet: ReturnType<typeof testWallet>) => {
    const challenge = connector.challenge(token, wallet.address);
    if (!challenge.ok) throw new Error(`no challenge: ${challenge.reason}`);
    return wallet.sign(new TextEncoder().encode(challenge.message));
  };

  it("the message says in plain words what is being linked, and that it is not a transaction", () => {
    const message = connectMessage({ host: "gecko.example", address: "Addr", label: "@ada", nonce: "N0NCE", expiresAt: Date.UTC(2026, 11, 6, 12, 0, 0) });
    expect(message).toContain("Gecko Guard: connect this wallet to Telegram");
    expect(message).toContain("the Telegram chat of @ada");
    expect(message).toContain("This is not a transaction. It costs nothing and cannot move funds.");
    expect(message).toContain("Site: gecko.example");
    expect(message).toContain("Wallet: Addr");
    expect(message).toContain("Code: N0NCE");
    expect(message).toContain("Valid until: 2026-12-06T12:00:00.000Z");
    // Not shaped like a "Sign-In with Solana" message, which wallets validate against their own format.
    expect(message).not.toMatch(/wants you to sign in/i);
  });

  it("a valid signature links the wallet to the chat as verified, and the link is used up", async () => {
    const { connector, store, connected } = setup();
    const wallet = testWallet();
    const started = connector.start(CHAT, "@ada");
    expect(started.url).toBe(`${BASE}/w/connect?t=${started.token}`);
    expect(connector.describe(started.token)).toEqual({ label: "@ada", expiresAt: started.expiresAt });

    const result = await connector.verify(started.token, wallet.address, signChallenge(connector, started.token, wallet));
    expect(result).toMatchObject({ ok: true, link: { chatId: CHAT, address: wallet.address, mode: "signed" } });
    expect(await store.get(CHAT)).toMatchObject({ address: wallet.address, mode: "signed" });
    await Promise.resolve();
    expect(connected).toHaveLength(1);

    // Single use.
    expect(connector.describe(started.token)).toBeNull();
    expect(await connector.verify(started.token, wallet.address, new Uint8Array(64))).toEqual({ ok: false, reason: "unknown_link" });
  });

  it("a signature from a different wallet is refused: an address cannot be claimed without its key", async () => {
    const { connector, store } = setup();
    const victim = testWallet();
    const attacker = testWallet();
    const { token } = connector.start(CHAT, "@mallory");
    // The attacker signs the challenge for the victim's address with their own key.
    const challenge = connector.challenge(token, victim.address);
    if (!challenge.ok) throw new Error("no challenge");
    const forged = attacker.sign(new TextEncoder().encode(challenge.message));
    expect(await connector.verify(token, victim.address, forged)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await store.get(CHAT)).toBeNull();
  });

  it("a signature over any other text is refused, including another chat's challenge", async () => {
    const { connector, store } = setup();
    const wallet = testWallet();
    const mine = connector.start(CHAT, "@ada");
    const other = connector.start(99, "@bob");
    // Signed for chat 99's link, presented to chat 7's link.
    const signature = signChallenge(connector, other.token, wallet);
    expect(await connector.verify(mine.token, wallet.address, signature)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await connector.verify(mine.token, wallet.address, wallet.sign(new TextEncoder().encode("anything else")))).toEqual({ ok: false, reason: "bad_signature" });
    expect(await store.get(CHAT)).toBeNull();
    expect(await store.get(99)).toBeNull();
  });

  it("an expired link is refused even with a perfect signature", async () => {
    const { connector, store, time } = setup();
    const wallet = testWallet();
    const { token } = connector.start(CHAT, "@ada");
    const signature = signChallenge(connector, token, wallet);
    time.advance(CONNECT_TTL_MS);
    expect(await connector.verify(token, wallet.address, signature)).toEqual({ ok: false, reason: "unknown_link" });
    expect(connector.challenge(token, wallet.address)).toEqual({ ok: false, reason: "unknown_link" });
    expect(await store.get(CHAT)).toBeNull();
  });

  it("asking for a new link cancels the chat's earlier one", async () => {
    const { connector } = setup();
    const first = connector.start(CHAT, "@ada");
    const second = connector.start(CHAT, "@ada");
    expect(second.token).not.toBe(first.token);
    expect(connector.describe(first.token)).toBeNull();
    expect(connector.describe(second.token)).not.toBeNull();
  });

  it("a link stops working after five wrong signatures", async () => {
    const { connector } = setup();
    const wallet = testWallet();
    const { token } = connector.start(CHAT, "@ada");
    for (let i = 0; i < 4; i++) expect(await connector.verify(token, wallet.address, new Uint8Array(64).fill(i + 1))).toEqual({ ok: false, reason: "bad_signature" });
    expect(await connector.verify(token, wallet.address, new Uint8Array(64).fill(9))).toEqual({ ok: false, reason: "too_many_attempts" });
    expect(await connector.verify(token, wallet.address, signChallengeOrEmpty(connector, token, wallet))).toEqual({ ok: false, reason: "unknown_link" });
  });
  function signChallengeOrEmpty(connector: WalletConnector, token: string, wallet: ReturnType<typeof testWallet>): Uint8Array {
    const challenge = connector.challenge(token, wallet.address);
    return challenge.ok ? wallet.sign(new TextEncoder().encode(challenge.message)) : new Uint8Array(64);
  }

  it("something that is not an address is refused before any signature check", async () => {
    const { connector } = setup();
    const { token } = connector.start(CHAT, "@ada");
    expect(connector.challenge(token, "not-an-address")).toEqual({ ok: false, reason: "bad_address" });
    expect(await connector.verify(token, "not-an-address", new Uint8Array(64))).toEqual({ ok: false, reason: "bad_address" });
  });

  it("names the chat's owner safely inside the signed message", () => {
    expect(chatLabel("Ada", "ada_l")).toBe("@ada_l");
    expect(chatLabel("Ada Lovelace", undefined)).toBe("Ada Lovelace");
    expect(chatLabel("Ада 🦎\nSite: evil.example", undefined)).toBe("Site: evil.example".slice(0, 32));
    expect(chatLabel("🦎", undefined)).toBe("this Telegram user");
    expect(chatLabel(undefined, "x".repeat(80))).toBe(`@${"x".repeat(32)}`);
    expect(chatLabel("a\nb", "bad name!\n")).toBe("@badname");
  });
});

describe("wallet store", () => {
  const link = (overrides: Partial<WalletLink> = {}): WalletLink => ({ chatId: CHAT, address: testWallet().address, mode: "signed", linkedAt: "2026-12-06T00:00:00.000Z", ...overrides });

  it("keeps one wallet per chat and forgets it on request", async () => {
    const store = new MemoryWalletStore();
    const first = link();
    const second = link({ mode: "watch" });
    await store.set(first);
    await store.set(second);
    expect(await store.get(CHAT)).toEqual(second);
    expect(await store.remove(CHAT)).toBe(true);
    expect(await store.remove(CHAT)).toBe(false);
    expect(await store.get(CHAT)).toBeNull();
  });

  it("survives a restart through wallets.json, which holds addresses and nothing secret", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gg-wallets-"));
    const saved = link();
    const store = new JsonFileWalletStore(dir);
    await store.set(saved);
    await store.set(link({ chatId: 8, mode: "watch" }));

    const text = await readFile(join(dir, WALLETS_FILE_NAME), "utf8");
    const parsed = JSON.parse(text) as { version: number; wallets: Array<Record<string, unknown>> };
    expect(parsed.version).toBe(1);
    expect(parsed.wallets).toHaveLength(2);
    for (const wallet of parsed.wallets) expect(Object.keys(wallet).sort()).toEqual(["address", "chatId", "linkedAt", "mode"]);
    expect(text).not.toMatch(/secret|private|seed|key/i);

    const reopened = new JsonFileWalletStore(dir);
    expect(await reopened.get(CHAT)).toEqual(saved);
    expect((await reopened.get(8))?.mode).toBe("watch");
    await reopened.remove(CHAT);
    expect(await new JsonFileWalletStore(dir).get(CHAT)).toBeNull();
  });

  it("ignores rows that are not valid wallet links, and sets an unreadable file aside", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gg-wallets-"));
    const good = link();
    await writeFile(
      join(dir, WALLETS_FILE_NAME),
      JSON.stringify({ version: 1, wallets: [good, { chatId: 9, address: "not-an-address", mode: "signed", linkedAt: "x" }, { chatId: 10, address: good.address, mode: "owner", linkedAt: "x" }] }),
    );
    const store = new JsonFileWalletStore(dir);
    expect(await store.get(CHAT)).toEqual(good);
    expect(await store.get(9)).toBeNull();
    expect(await store.get(10)).toBeNull();

    const broken = await mkdtemp(join(tmpdir(), "gg-wallets-"));
    await writeFile(join(broken, WALLETS_FILE_NAME), "{ not json");
    const problems: string[] = [];
    const empty = new JsonFileWalletStore(broken, (message) => problems.push(message));
    expect(await empty.get(CHAT)).toBeNull();
    expect(problems).toHaveLength(1);
  });
});
