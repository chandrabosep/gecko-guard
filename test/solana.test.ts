import { describe, expect, it } from "vitest";
import { base58Decode, base58Encode, decodePublicKey, isPublicKey } from "../src/solana/base58.js";
import { SOL_MINT, USDC_MINT } from "../src/solana/constants.js";
import { verifyEd25519 } from "../src/solana/ed25519.js";
import { RpcError, SolanaRpc } from "../src/solana/rpc.js";
import { isFullySigned, isSignedBy, parseTransaction, sameBytes, TransactionParseError, transactionSignature } from "../src/solana/tx.js";
import { fillerKey, fromBase64, RECORDED_ORDER, signModified, signTransaction, testWallet, unsignedTransaction } from "./helpers/solana.js";

describe("base58", () => {
  it("round-trips bytes, including leading zeros", () => {
    for (const bytes of [new Uint8Array(0), Uint8Array.from([0]), Uint8Array.from([0, 0, 1, 2, 255]), fillerKey(255), fillerKey(0)]) {
      expect(base58Decode(base58Encode(bytes))).toEqual(bytes);
    }
  });

  it("matches known Solana addresses", () => {
    // The System Program is 32 zero bytes, written as 32 ones.
    expect(base58Encode(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    expect(decodePublicKey(SOL_MINT)).toHaveLength(32);
    expect(base58Encode(decodePublicKey(USDC_MINT)!)).toBe(USDC_MINT);
  });

  it("rejects text that is not an address", () => {
    expect(base58Decode("0OIl")).toBeNull();
    expect(isPublicKey("hello")).toBe(false);
    expect(isPublicKey(`${SOL_MINT}x`)).toBe(false);
    expect(isPublicKey("1".repeat(31))).toBe(false);
    expect(isPublicKey(` ${SOL_MINT} `)).toBe(true);
  });
});

describe("ed25519", () => {
  it("accepts a real signature and nothing else", () => {
    const wallet = testWallet();
    const message = new TextEncoder().encode("Gecko Guard test message");
    const signature = wallet.sign(message);
    expect(verifyEd25519(message, signature, wallet.publicKey)).toBe(true);
    expect(verifyEd25519(new TextEncoder().encode("Gecko Guard test messagf"), signature, wallet.publicKey)).toBe(false);
    expect(verifyEd25519(message, signature, testWallet().publicKey)).toBe(false);
    const flipped = Uint8Array.from(signature);
    flipped[10] = (flipped[10] ?? 0) ^ 1;
    expect(verifyEd25519(message, flipped, wallet.publicKey)).toBe(false);
  });

  it("returns false for malformed input instead of throwing", () => {
    const wallet = testWallet();
    expect(verifyEd25519(new Uint8Array(3), new Uint8Array(10), wallet.publicKey)).toBe(false);
    expect(verifyEd25519(new Uint8Array(3), new Uint8Array(64), new Uint8Array(5))).toBe(false);
  });
});

describe("transaction reading", () => {
  it("reads the transaction Jupiter really built: version 0, one signer, the taker", () => {
    const tx = parseTransaction(fromBase64(String(RECORDED_ORDER["transaction"])));
    expect(tx.version).toBe(0);
    expect(tx.numRequiredSignatures).toBe(1);
    expect(tx.signers).toEqual([RECORDED_ORDER["taker"]]);
    expect(isFullySigned(tx)).toBe(false);
    expect(transactionSignature(tx)).toBeNull();
    expect(isSignedBy(tx, String(RECORDED_ORDER["taker"]))).toBe(false);
  });

  it("recognises the signer's signature over the message", () => {
    const wallet = testWallet();
    const unsigned = unsignedTransaction({ signers: [wallet.publicKey] });
    expect(isSignedBy(parseTransaction(unsigned), wallet.address)).toBe(false);

    const signed = parseTransaction(signTransaction(unsigned, wallet));
    expect(isSignedBy(signed, wallet.address)).toBe(true);
    expect(isFullySigned(signed)).toBe(true);
    expect(transactionSignature(signed)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{60,90}$/);
    expect(sameBytes(signed.message, parseTransaction(unsigned).message)).toBe(true);
  });

  it("a signature by another key, or over other bytes, does not count", () => {
    const wallet = testWallet();
    const thief = testWallet();
    const unsigned = unsignedTransaction({ signers: [wallet.publicKey] });
    // Signed by someone else, placed in the wallet's slot.
    expect(isSignedBy(parseTransaction(signTransaction(unsigned, thief)), wallet.address)).toBe(false);
    // A valid signature, then the message is changed afterwards.
    const tampered = Uint8Array.from([...signTransaction(unsigned, wallet), 9]);
    expect(isSignedBy(parseTransaction(tampered), wallet.address)).toBe(false);
    // A wallet that is not a signer of this transaction at all.
    expect(isSignedBy(parseTransaction(signTransaction(unsigned, wallet)), thief.address)).toBe(false);
  });

  it("a wallet that changes the message before signing is still a valid signer, and the change is visible", () => {
    const wallet = testWallet();
    const unsigned = unsignedTransaction({ signers: [wallet.publicKey] });
    const modified = parseTransaction(signModified(unsigned, wallet));
    expect(isSignedBy(modified, wallet.address)).toBe(true);
    expect(sameBytes(modified.message, parseTransaction(unsigned).message)).toBe(false);
  });

  it("a transaction that needs a second signature is not fully signed by the wallet alone", () => {
    const wallet = testWallet();
    const unsigned = unsignedTransaction({ signers: [fillerKey(3), wallet.publicKey] });
    const signed = parseTransaction(signTransaction(unsigned, wallet, 1));
    expect(signed.numRequiredSignatures).toBe(2);
    expect(isSignedBy(signed, wallet.address)).toBe(true);
    expect(isFullySigned(signed)).toBe(false);
  });

  it("rejects bytes that are not a transaction", () => {
    for (const bytes of [new Uint8Array(0), Uint8Array.from([1, 2, 3]), Uint8Array.from([0, 1, 2]), new Uint8Array(70).fill(1)]) {
      expect(() => parseTransaction(bytes)).toThrow(TransactionParseError);
    }
  });
});

describe("RPC client", () => {
  function fakeRpc(handler: (method: string, params: unknown[]) => unknown, clock = { now: 0 }) {
    const calls: Array<{ method: string; params: unknown[] }> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      calls.push({ method: body.method, params: body.params });
      const out = handler(body.method, body.params);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(out as object) }), { status: 200 });
    }) as typeof fetch;
    const rpc = new SolanaRpc({
      url: "https://rpc.example/?api-key=SECRET-KEY",
      fetchImpl,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    return { rpc, calls };
  }
  const account = (mint: string, amount: string, decimals: number, state = "initialized") => ({
    account: { data: { parsed: { info: { mint, state, tokenAmount: { amount, decimals } } } } },
  });

  it("sums a mint's accounts across both token programs and keeps frozen ones apart", async () => {
    const { rpc, calls } = fakeRpc((_method, params) => {
      const programId = (params[1] as { programId: string }).programId;
      return programId.startsWith("Tokenkeg")
        ? { result: { value: [account("MintA", "100", 6), account("MintA", "50", 6), account("MintB", "7", 9, "frozen"), account("MintC", "0", 2)] } }
        : { result: { value: [account("MintD", "12345678901234567890", 9)] } };
    });
    const balances = await rpc.getTokenBalances("Owner");
    expect(calls.map((c) => (c.params[1] as { programId: string }).programId)).toEqual([
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    ]);
    expect(balances).toEqual([
      { mint: "MintA", amountRaw: 150n, decimals: 6, frozenRaw: 0n },
      { mint: "MintB", amountRaw: 0n, decimals: 9, frozenRaw: 7n },
      // Larger than a JavaScript number can hold exactly: kept as a bigint.
      { mint: "MintD", amountRaw: 12345678901234567890n, decimals: 9, frozenRaw: 0n },
    ]);
  });

  it("an error never carries the RPC URL, which may hold a provider key", async () => {
    const { rpc } = fakeRpc(() => ({ error: { code: -32005, message: "Too many requests" } }));
    const err = await rpc.getBalance("Owner").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(-32005);
    expect(String((err as Error).message)).not.toContain("SECRET-KEY");
    expect(String((err as Error).message)).not.toContain("rpc.example");

    const down = fakeRpc(() => new Response("nope", { status: 503 }));
    const httpErr = (await down.rpc.getBlockHeight().catch((e: unknown) => e)) as RpcError;
    expect(httpErr.kind).toBe("http");
    expect(httpErr.message).not.toContain("SECRET-KEY");
  });

  it("confirm: confirmed, failed on chain, expired, and still unknown are four different answers", async () => {
    const confirmed = fakeRpc(() => ({ result: { value: [{ confirmationStatus: "confirmed", err: null }] } }));
    expect(await confirmed.rpc.confirm("sig")).toEqual({ status: "confirmed" });

    const failed = fakeRpc(() => ({ result: { value: [{ confirmationStatus: "confirmed", err: { InstructionError: [2, { Custom: 6001 }] } }] } }));
    expect(await failed.rpc.confirm("sig")).toMatchObject({ status: "failed" });

    // Never seen, and the chain is past the transaction's last valid block: it can never land.
    const expired = fakeRpc((method) => (method === "getBlockHeight" ? { result: 1_001 } : { result: { value: [null] } }));
    expect(await expired.rpc.confirm("sig", { lastValidBlockHeight: 1_000 })).toEqual({ status: "expired" });

    // Never seen, still inside its window: we stop waiting, and say so.
    const pending = fakeRpc((method) => (method === "getBlockHeight" ? { result: 900 } : { result: { value: [null] } }));
    expect(await pending.rpc.confirm("sig", { lastValidBlockHeight: 1_000, timeoutMs: 5_000, pollMs: 1_000 })).toEqual({ status: "unknown" });
    expect(pending.calls.filter((c) => c.method === "getSignatureStatuses").length).toBeGreaterThan(2);
  });

  it("sends a signed transaction as base64 with the node's own simulation left on", async () => {
    const { rpc, calls } = fakeRpc(() => ({ result: "5ignature" }));
    expect(await rpc.sendRawTransaction("AAEC")).toBe("5ignature");
    expect(calls[0]).toMatchObject({ method: "sendTransaction", params: ["AAEC", { encoding: "base64", skipPreflight: false }] });
  });
});
