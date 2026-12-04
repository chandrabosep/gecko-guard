/** Base58 alphabet (no 0, O, I, l), 32 to 44 characters: the shape of a Solana address. */
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MINT_IN_TEXT_RE = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/;

export function isMintAddress(input: string): boolean {
  return MINT_RE.test(input.trim());
}

/** First thing in a sentence that looks like a Solana address, if any. */
export function findMintAddress(text: string): string | null {
  return MINT_IN_TEXT_RE.exec(text)?.[0] ?? null;
}

/** "$Bonk " -> "bonk". Used for matching, never for display. */
export function normalizeQuery(input: string): string {
  return input.trim().replace(/^\$+/, "").replace(/\s+/g, " ").toLowerCase();
}

export type InputKind = { kind: "mint"; mint: string } | { kind: "name"; query: string } | { kind: "empty" };

export function classifyInput(input: string): InputKind {
  const trimmed = input.trim();
  if (trimmed === "") return { kind: "empty" };
  if (isMintAddress(trimmed)) return { kind: "mint", mint: trimmed };
  const query = normalizeQuery(trimmed);
  return query === "" ? { kind: "empty" } : { kind: "name", query };
}
