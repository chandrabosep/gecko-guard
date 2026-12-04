import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountLinker, JsonFileLinkStore, LINKS_FILE_NAME, MemoryLinkStore, normalizePairingCode, PairingCodes, randomPairingCode } from "../src/linking/index.js";

const MINUTE = 60_000;

function clock(start = 1_800_000_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

/** Hands out the given codes in order. */
function sequence(...codes: string[]) {
  let i = 0;
  return () => codes[Math.min(i++, codes.length - 1)] ?? "000000";
}

describe("pairing codes", () => {
  it("makes six-digit codes, zero-padded", () => {
    for (let i = 0; i < 200; i++) expect(randomPairingCode()).toMatch(/^\d{6}$/);
  });

  it("accepts a code typed with spaces or a dash, and nothing that is not six digits", () => {
    expect(normalizePairingCode(" 123 456 ")).toBe("123456");
    expect(normalizePairingCode("123-456")).toBe("123456");
    expect(normalizePairingCode("12345")).toBeNull();
    expect(normalizePairingCode("1234567")).toBeNull();
    expect(normalizePairingCode("12a456")).toBeNull();
    expect(normalizePairingCode("")).toBeNull();
  });

  it("redeems a fresh code for the Alexa account it was issued to", () => {
    const t = clock();
    const codes = new PairingCodes({ now: t.now, generate: sequence("481516") });
    const issued = codes.issue("alexa-user-1");
    expect(issued).toEqual({ ok: true, code: "481516", expiresAt: t.now() + 10 * MINUTE });
    expect(codes.redeem("481516", 7)).toEqual({ ok: true, alexaUserId: "alexa-user-1" });
  });

  it("is single use: the second redeem fails, even from the same chat", () => {
    const codes = new PairingCodes({ generate: sequence("481516") });
    codes.issue("alexa-user-1");
    expect(codes.redeem("481516", 7).ok).toBe(true);
    expect(codes.redeem("481516", 7)).toEqual({ ok: false, reason: "invalid" });
    expect(codes.redeem("481516", 8)).toEqual({ ok: false, reason: "invalid" });
  });

  it("still works just before ten minutes are up", () => {
    const t = clock();
    const codes = new PairingCodes({ now: t.now, generate: sequence("481516") });
    codes.issue("alexa-user-1");
    t.advance(10 * MINUTE - 1);
    expect(codes.redeem("481516", 7)).toEqual({ ok: true, alexaUserId: "alexa-user-1" });
  });

  it("expires at ten minutes, and an expired code is used up too", () => {
    const t = clock();
    const codes = new PairingCodes({ now: t.now, generate: sequence("481516") });
    codes.issue("alexa-user-1");
    t.advance(10 * MINUTE);
    expect(codes.redeem("481516", 7)).toEqual({ ok: false, reason: "expired" });
    expect(codes.redeem("481516", 7)).toEqual({ ok: false, reason: "invalid" });
  });

  it("gives an Alexa account one live code at a time", () => {
    const codes = new PairingCodes({ generate: sequence("111111", "222222") });
    codes.issue("alexa-user-1");
    codes.issue("alexa-user-1");
    expect(codes.redeem("111111", 7)).toEqual({ ok: false, reason: "invalid" });
    expect(codes.redeem("222222", 7)).toEqual({ ok: true, alexaUserId: "alexa-user-1" });
  });

  it("never hands two accounts the same live code", () => {
    const codes = new PairingCodes({ generate: sequence("111111", "111111", "333333") });
    const a = codes.issue("alexa-user-1");
    const b = codes.issue("alexa-user-2");
    expect(a.ok && a.code).toBe("111111");
    expect(b.ok && b.code).toBe("333333");
  });

  it("limits how many codes one Alexa account can request", () => {
    const t = clock();
    const codes = new PairingCodes({ now: t.now, maxIssues: 3, issueWindowMs: 10 * MINUTE });
    for (let i = 0; i < 3; i++) expect(codes.issue("alexa-user-1").ok).toBe(true);
    const blocked = codes.issue("alexa-user-1");
    expect(blocked).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(!blocked.ok && blocked.retryAfterMs).toBe(10 * MINUTE);
    // Other accounts are not affected, and the limit lifts when the window passes.
    expect(codes.issue("alexa-user-2").ok).toBe(true);
    t.advance(10 * MINUTE);
    expect(codes.issue("alexa-user-1").ok).toBe(true);
  });

  it("locks a chat out after too many wrong codes, so the code space cannot be searched", () => {
    const t = clock();
    const codes = new PairingCodes({ now: t.now, generate: sequence("481516"), maxFailedRedeems: 5, redeemWindowMs: 60 * MINUTE, ttlMs: 3 * 60 * MINUTE });
    codes.issue("alexa-user-1");
    for (let i = 0; i < 5; i++) expect(codes.redeem(`00000${i}`, 7)).toEqual({ ok: false, reason: "invalid" });
    // Even the right code is refused while the chat is locked out, and it is not used up.
    expect(codes.redeem("481516", 7)).toEqual({ ok: false, reason: "rate_limited" });
    expect(codes.redeem("481516", 8)).toEqual({ ok: true, alexaUserId: "alexa-user-1" });
    t.advance(60 * MINUTE);
    expect(codes.redeem("999999", 7)).toEqual({ ok: false, reason: "invalid" });
  });

  it("treats malformed input as a wrong guess", () => {
    const codes = new PairingCodes({ maxFailedRedeems: 2 });
    expect(codes.redeem("hello", 7)).toEqual({ ok: false, reason: "invalid" });
    expect(codes.redeem("", 7)).toEqual({ ok: false, reason: "invalid" });
    expect(codes.redeem("123456", 7)).toEqual({ ok: false, reason: "rate_limited" });
  });
});

describe("link store (JSON file)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gecko-guard-links-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts empty when there is no file, and creates the data folder on first write", async () => {
    const nested = join(dir, "not", "yet", "there");
    const store = new JsonFileLinkStore(nested);
    expect(await store.chatFor("alexa-user-1")).toBeNull();
    await store.link({ alexaUserId: "alexa-user-1", chatId: 7, linkedAt: "2026-12-04T16:00:00.000Z" });
    expect(JSON.parse(readFileSync(join(nested, LINKS_FILE_NAME), "utf8"))).toEqual({
      version: 1,
      links: [{ alexaUserId: "alexa-user-1", chatId: 7, linkedAt: "2026-12-04T16:00:00.000Z" }],
    });
  });

  it("survives a restart", async () => {
    const first = new JsonFileLinkStore(dir);
    await first.link({ alexaUserId: "alexa-user-1", chatId: 7, linkedAt: "2026-12-04T16:00:00.000Z" });
    await first.link({ alexaUserId: "alexa-user-2", chatId: -100123, linkedAt: "2026-12-04T16:01:00.000Z" });

    const second = new JsonFileLinkStore(dir);
    expect(await second.chatFor("alexa-user-1")).toBe(7);
    expect(await second.chatFor("alexa-user-2")).toBe(-100123);
    expect(await second.chatFor("alexa-user-3")).toBeNull();
  });

  it("re-linking an Alexa account replaces its old chat", async () => {
    const store = new JsonFileLinkStore(dir);
    await store.link({ alexaUserId: "alexa-user-1", chatId: 7, linkedAt: "a" });
    await store.link({ alexaUserId: "alexa-user-1", chatId: 8, linkedAt: "b" });
    expect(await store.chatFor("alexa-user-1")).toBe(8);
    expect(await store.countForChat(7)).toBe(0);
  });

  it("unlinking a chat removes every Alexa account that pointed at it, on disk too", async () => {
    const store = new JsonFileLinkStore(dir);
    await store.link({ alexaUserId: "alexa-user-1", chatId: 7, linkedAt: "a" });
    await store.link({ alexaUserId: "alexa-user-2", chatId: 7, linkedAt: "b" });
    await store.link({ alexaUserId: "alexa-user-3", chatId: 9, linkedAt: "c" });
    expect(await store.unlinkChat(7)).toBe(2);
    expect(await store.unlinkChat(7)).toBe(0);

    const reloaded = new JsonFileLinkStore(dir);
    expect(await reloaded.chatFor("alexa-user-1")).toBeNull();
    expect(await reloaded.chatFor("alexa-user-3")).toBe(9);
  });

  it("keeps every link when many are written at once", async () => {
    const store = new JsonFileLinkStore(dir);
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.link({ alexaUserId: `alexa-user-${i}`, chatId: i, linkedAt: "x" })));
    const reloaded = new JsonFileLinkStore(dir);
    for (let i = 0; i < 25; i++) expect(await reloaded.chatFor(`alexa-user-${i}`)).toBe(i);
    expect(readdirSync(dir)).toEqual([LINKS_FILE_NAME]);
  });

  it("moves an unreadable file aside instead of crashing or overwriting it", async () => {
    writeFileSync(join(dir, LINKS_FILE_NAME), "{ this is not json");
    const problems: string[] = [];
    const store = new JsonFileLinkStore(dir, (message) => problems.push(message));
    expect(await store.chatFor("alexa-user-1")).toBeNull();
    expect(problems).toHaveLength(1);
    expect(readdirSync(dir).some((name) => name.startsWith(`${LINKS_FILE_NAME}.unreadable-`))).toBe(true);
    await store.link({ alexaUserId: "alexa-user-1", chatId: 7, linkedAt: "a" });
    expect(await new JsonFileLinkStore(dir).chatFor("alexa-user-1")).toBe(7);
  });

  it("ignores entries that are not well-formed links", async () => {
    writeFileSync(
      join(dir, LINKS_FILE_NAME),
      JSON.stringify({ version: 1, links: [{ alexaUserId: "ok", chatId: 5, linkedAt: "a" }, { alexaUserId: "", chatId: 6, linkedAt: "a" }, { chatId: "7" }, null] }),
    );
    const store = new JsonFileLinkStore(dir);
    expect(await store.chatFor("ok")).toBe(5);
    expect(await store.countForChat(6)).toBe(0);
  });
});

describe("account linker", () => {
  it("links the Alexa account behind a code to the chat that sends it", async () => {
    const t = clock();
    const linker = new AccountLinker(new MemoryLinkStore(), { now: t.now, generate: sequence("481516") });
    expect(await linker.chatFor("alexa-user-1")).toBeNull();
    linker.issueCode("alexa-user-1");
    expect(await linker.redeemCode("481 516", 7)).toEqual({ ok: true });
    expect(await linker.chatFor("alexa-user-1")).toBe(7);
    expect(await linker.countForChat(7)).toBe(1);
  });

  it("does not link on a wrong or expired code", async () => {
    const t = clock();
    const linker = new AccountLinker(new MemoryLinkStore(), { now: t.now, generate: sequence("481516") });
    linker.issueCode("alexa-user-1");
    expect(await linker.redeemCode("000000", 7)).toEqual({ ok: false, reason: "invalid" });
    t.advance(11 * MINUTE);
    expect(await linker.redeemCode("481516", 7)).toEqual({ ok: false, reason: "expired" });
    expect(await linker.chatFor("alexa-user-1")).toBeNull();
  });

  it("unlink disconnects the chat", async () => {
    const linker = new AccountLinker(new MemoryLinkStore(), { generate: sequence("481516") });
    linker.issueCode("alexa-user-1");
    await linker.redeemCode("481516", 7);
    expect(await linker.unlinkChat(7)).toBe(1);
    expect(await linker.chatFor("alexa-user-1")).toBeNull();
  });

  it("says how long a code lasts", () => {
    expect(new AccountLinker(new MemoryLinkStore()).codeTtlMinutes).toBe(10);
  });

  it("reports the code an account can still use, and stops once it is used, replaced or expired", async () => {
    const t = clock();
    const linker = new AccountLinker(new MemoryLinkStore(), { now: t.now, generate: sequence("111111", "222222", "333333") });
    expect(linker.liveCode("alexa-user-1")).toBeNull();

    const first = linker.issueCode("alexa-user-1");
    expect(linker.liveCode("alexa-user-1")).toEqual({ code: "111111", expiresAt: first.ok ? first.expiresAt : -1 });
    expect(linker.liveCode("alexa-user-2")).toBeNull();
    // Looking does not use the code up or count against the limit on new codes.
    for (let i = 0; i < 20; i++) linker.liveCode("alexa-user-1");
    expect(linker.liveCode("alexa-user-1")?.code).toBe("111111");

    linker.issueCode("alexa-user-1");
    expect(linker.liveCode("alexa-user-1")?.code).toBe("222222");
    t.advance(10 * MINUTE);
    expect(linker.liveCode("alexa-user-1")).toBeNull();

    linker.issueCode("alexa-user-1");
    await linker.redeemCode("333333", 7);
    expect(linker.liveCode("alexa-user-1")).toBeNull();
  });

  it("tells listeners about each new link, and only about links that were made", async () => {
    const linker = new AccountLinker(new MemoryLinkStore(), { generate: sequence("481516") });
    const seen: Array<{ alexaUserId: string; chatId: number }> = [];
    linker.onLinked((link) => void seen.push(link));
    linker.issueCode("alexa-user-1");
    await linker.redeemCode("000000", 7);
    await linker.redeemCode("481516", 7);
    await linker.redeemCode("481516", 7);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen).toEqual([{ alexaUserId: "alexa-user-1", chatId: 7 }]);
  });

  it("a listener that throws or rejects does not fail the link or stop the other listeners", async () => {
    const linker = new AccountLinker(new MemoryLinkStore(), { generate: sequence("481516") });
    let reached = 0;
    linker.onLinked(() => {
      throw new Error("boom");
    });
    linker.onLinked(async () => {
      throw new Error("async boom");
    });
    linker.onLinked(() => void reached++);
    linker.issueCode("alexa-user-1");
    expect(await linker.redeemCode("481516", 7)).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reached).toBe(1);
    expect(await linker.chatFor("alexa-user-1")).toBe(7);
  });

  it("the link is already stored by the time a listener runs", async () => {
    const linker = new AccountLinker(new MemoryLinkStore(), { generate: sequence("481516") });
    const chats: Array<number | null> = [];
    linker.onLinked(async ({ alexaUserId }) => void chats.push(await linker.chatFor(alexaUserId)));
    linker.issueCode("alexa-user-1");
    await linker.redeemCode("481516", 7);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(chats).toEqual([7]);
  });
});
