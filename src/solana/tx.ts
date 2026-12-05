import { base58Encode, decodePublicKey } from "./base58.js";
import { verifyEd25519 } from "./ed25519.js";

/**
 * Just enough of Solana's transaction wire format to check what a wallet sent
 * back: who has to sign, whether they did, and whether the message is still
 * the one Jupiter built. Nothing here builds or signs a transaction.
 *
 *   transaction = shortvec(signature count) | signatures (64 bytes each) | message
 *   message     = [0x80 | version]? | header (3 bytes) | shortvec(key count) | keys (32 bytes each) | blockhash (32) | ...
 *
 * The first `numRequiredSignatures` keys are the signers, in the same order as
 * the signatures; the first of them pays the fee.
 */

export class TransactionParseError extends Error {
  override readonly name = "TransactionParseError";
}

export interface ParsedTransaction {
  /** One 64-byte entry per required signer. All zeros means "not signed yet". */
  signatures: Uint8Array[];
  /** The exact bytes every signature covers. */
  message: Uint8Array;
  version: "legacy" | number;
  numRequiredSignatures: number;
  /** Base58 addresses of the required signers, fee payer first. */
  signers: string[];
  recentBlockhash: string;
}

function readShortVec(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let at = offset;
  for (;;) {
    const byte = bytes[at];
    if (byte === undefined) throw new TransactionParseError("transaction ends inside a length");
    at++;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift > 14) throw new TransactionParseError("length is too long");
  }
  return { value, next: at };
}

export function parseTransaction(bytes: Uint8Array): ParsedTransaction {
  const count = readShortVec(bytes, 0);
  let at = count.next;
  if (count.value < 1 || count.value > 16) throw new TransactionParseError("unexpected number of signatures");
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < count.value; i++) {
    if (at + 64 > bytes.length) throw new TransactionParseError("transaction ends inside a signature");
    signatures.push(bytes.subarray(at, at + 64));
    at += 64;
  }

  const message = bytes.subarray(at);
  let m = 0;
  const first = message[m];
  if (first === undefined) throw new TransactionParseError("transaction has no message");
  let version: ParsedTransaction["version"] = "legacy";
  if ((first & 0x80) !== 0) {
    version = first & 0x7f;
    m++;
  }
  const numRequiredSignatures = message[m];
  if (numRequiredSignatures === undefined || message[m + 2] === undefined) throw new TransactionParseError("message has no header");
  m += 3;
  if (numRequiredSignatures !== signatures.length) throw new TransactionParseError("signature count does not match the message header");

  const keys = readShortVec(message, m);
  m = keys.next;
  if (keys.value < numRequiredSignatures) throw new TransactionParseError("fewer account keys than signers");
  if (m + keys.value * 32 + 32 > message.length) throw new TransactionParseError("message ends inside its account keys");
  const signers: string[] = [];
  for (let i = 0; i < numRequiredSignatures; i++) signers.push(base58Encode(message.subarray(m + i * 32, m + (i + 1) * 32)));
  m += keys.value * 32;
  const recentBlockhash = base58Encode(message.subarray(m, m + 32));

  return { signatures, message, version, numRequiredSignatures, signers, recentBlockhash };
}

function isBlank(signature: Uint8Array): boolean {
  return signature.every((byte) => byte === 0);
}

/** True when `address` is a required signer and its signature over the message is valid. */
export function isSignedBy(tx: ParsedTransaction, address: string): boolean {
  const index = tx.signers.indexOf(address);
  const signature = tx.signatures[index];
  const key = decodePublicKey(address);
  if (index === -1 || !signature || !key || isBlank(signature)) return false;
  return verifyEd25519(tx.message, signature, key);
}

/** True when every required signer has signed. Only then can a transaction be sent through an ordinary RPC node. */
export function isFullySigned(tx: ParsedTransaction): boolean {
  return tx.signatures.every((signature) => !isBlank(signature));
}

/** A transaction's id on chain: its first signature, base58. */
export function transactionSignature(tx: ParsedTransaction): string | null {
  const first = tx.signatures[0];
  return first && !isBlank(first) ? base58Encode(first) : null;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
