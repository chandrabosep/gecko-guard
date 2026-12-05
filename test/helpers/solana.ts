import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { base58Encode } from "../../src/solana/base58.js";
import type { JupiterOrder } from "../../src/solana/jupiter.js";
import { readFixture } from "./replay.js";

/**
 * Test wallets and hand-built transactions. The keypairs are generated per
 * test run and control nothing: they exist so the signature checks run against
 * real Ed25519 signatures. The transactions have the real wire layout but no
 * instructions, and are never sent anywhere.
 */

export interface TestWallet {
  address: string;
  publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

export function testWallet(): TestWallet {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  return { address: base58Encode(raw), publicKey: raw, sign: (message) => new Uint8Array(sign(null, message, privateKey as KeyObject)) };
}

/** A filler 32-byte key (a program id, a second signer) that is clearly not a wallet. */
export function fillerKey(byte: number): Uint8Array {
  return new Uint8Array(32).fill(byte);
}

export interface UnsignedTxOptions {
  /** The 32-byte keys that must sign, fee payer first. */
  signers: Uint8Array[];
  /** Extra bytes at the end of the message, to make two transactions differ. */
  tail?: number[];
  blockhashByte?: number;
}

/** An unsigned version-0 transaction: blank signatures, then a message with a header, the signer keys and a blockhash. */
export function unsignedTransaction(options: UnsignedTxOptions): Uint8Array {
  const { signers } = options;
  const program = fillerKey(9);
  const message = [
    0x80, // version 0
    signers.length, // required signatures
    0, // read-only signed
    1, // read-only unsigned
    signers.length + 1, // account key count
    ...signers.flatMap((key) => [...key]),
    ...program,
    ...new Uint8Array(32).fill(options.blockhashByte ?? 7), // recent blockhash
    0, // no instructions
    0, // no address table lookups
    ...(options.tail ?? []),
  ];
  return Uint8Array.from([signers.length, ...new Uint8Array(64 * signers.length), ...message]);
}

export const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
export const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

/** Signs a transaction the way a wallet does: the signature over the message goes into the wallet's slot. */
export function signTransaction(unsigned: Uint8Array, wallet: TestWallet, slot = 0): Uint8Array {
  const count = unsigned[0] ?? 0;
  const message = unsigned.subarray(1 + 64 * count);
  const signed = Uint8Array.from(unsigned);
  signed.set(wallet.sign(message), 1 + 64 * slot);
  return signed;
}

/**
 * What a wallet that adds its own instructions does: the message changes (here,
 * extra bytes at the end) and the signature covers the changed message.
 */
export function signModified(unsigned: Uint8Array, wallet: TestWallet): Uint8Array {
  const grown = Uint8Array.from([...unsigned, 1, 2, 3]);
  return signTransaction(grown, wallet);
}

/** The /order response recorded live for 0.01 SOL -> BONK (test/fixtures/solana). */
export const RECORDED_ORDER = readFixture<Record<string, unknown>>("solana/jupiter-order-sol-bonk.json");
export const RECORDED_QUOTE = readFixture<Record<string, unknown>>("solana/jupiter-quote-sol-bonk.json");
export const RECORDED_INSUFFICIENT = readFixture<Record<string, unknown>>("solana/jupiter-order-insufficient-funds.json");
export const RECORDED_SIMPLE_PRICE = readFixture<Record<string, Record<string, number>>>("solana/coingecko-simple-price.json");
export const RECORDED_WALLET = readFixture<Record<string, unknown>>("solana/coingecko-wallet-balances.json");

/** A Jupiter order with sensible defaults, for tests that only care about a few fields. */
export function order(overrides: Partial<JupiterOrder> = {}): JupiterOrder {
  return {
    requestId: "req-1",
    inputMint: "So11111111111111111111111111111111111111112",
    outputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    inAmount: 10_000_000n,
    outAmount: 32_897_666_133n,
    minOutAmount: 32_733_177_802n,
    slippageBps: 50,
    priceImpactPct: 0.57,
    feeBps: 10,
    feeMint: "So11111111111111111111111111111111111111112",
    router: "metis",
    inUsdValue: 0.56,
    outUsdValue: 0.555,
    transaction: null,
    lastValidBlockHeight: 455_912_119,
    signatureFeeLamports: 5_000,
    prioritizationFeeLamports: 33_050,
    rentFeeLamports: 0,
    gasless: false,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}
