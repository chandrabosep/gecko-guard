/** Mainnet addresses and small helpers shared by the wallet, portfolio and trade code. */

/** Wrapped SOL. Jupiter takes this mint for native SOL and wraps or unwraps as needed. */
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** How Coingecko's wallet endpoint labels native SOL (the System Program address). */
export const NATIVE_SOL_ADDRESS = "11111111111111111111111111111111";

export const SOL_DECIMALS = 9;
export const USDC_DECIMALS = 6;
export const LAMPORTS_PER_SOL = 1_000_000_000n;

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** Public, rate-limited endpoint. Fine for a demo; set SOLANA_RPC_URL (e.g. a free Helius key) for anything more. */
export const DEFAULT_RPC_URL = "https://api.mainnet-beta.solana.com";

/** Coingecko coin ids of the two assets a trade is paid in or paid out to. */
export const COINGECKO_ID = { SOL: "solana", USDC: "usd-coin" } as const;

export type BaseAsset = "SOL" | "USDC";

export const BASE_ASSETS: Record<BaseAsset, { mint: string; decimals: number; symbol: BaseAsset; coingeckoId: string }> = {
  SOL: { mint: SOL_MINT, decimals: SOL_DECIMALS, symbol: "SOL", coingeckoId: COINGECKO_ID.SOL },
  USDC: { mint: USDC_MINT, decimals: USDC_DECIMALS, symbol: "USDC", coingeckoId: COINGECKO_ID.USDC },
};

export function solscanTxUrl(signature: string): string {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}`;
}

export function solscanAccountUrl(address: string): string {
  return `https://solscan.io/account/${encodeURIComponent(address)}`;
}
