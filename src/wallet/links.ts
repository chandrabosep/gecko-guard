/**
 * Links that open one of our pages inside a wallet app's own browser, where the
 * wallet is available to the page. Both are plain https links, which is all a
 * Telegram button accepts.
 *
 *   Phantom:  https://phantom.com/ul/browse/<url>?ref=<ref>
 *   Solflare: https://solflare.com/ul/v1/browse/<url>?ref=<ref>
 *
 * (docs.phantom.com/phantom-deeplinks/other-methods/browse, docs.solflare.com/solflare/technical/deeplinks/other-methods/browse)
 */

export type WalletApp = "phantom" | "solflare";

export const WALLET_APP_NAME: Record<WalletApp, string> = { phantom: "Phantom", solflare: "Solflare" };

export function browseLink(app: WalletApp, pageUrl: string, publicBaseUrl: string): string {
  const url = encodeURIComponent(pageUrl);
  const ref = encodeURIComponent(publicBaseUrl);
  return app === "phantom" ? `https://phantom.com/ul/browse/${url}?ref=${ref}` : `https://solflare.com/ul/v1/browse/${url}?ref=${ref}`;
}

export type WalletPage = "connect" | "sign";

/** Our own page for a one-time token. The token is the only parameter. */
export function walletPageUrl(publicBaseUrl: string, page: WalletPage, token: string): string {
  return `${publicBaseUrl.replace(/\/+$/, "")}/w/${page}?t=${encodeURIComponent(token)}`;
}
