import type { OutMessage } from "./messages.js";

/**
 * Banner pictures above a message. A bot message stays plain text (so it can be
 * long, and edited in place); the picture is its link preview, pointed at a
 * file this server hosts under `/assets/telegram` and shown large, above the text.
 */

export type Banner = "welcome" | "green" | "yellow" | "red" | "wallet" | "trade" | "linked" | "trending";

/** Where the pictures are served (src/server.ts), from web/telegram. */
export const TELEGRAM_ASSETS_PATH = "/assets/telegram";

/** Telegram caches a preview by address. Raise this when a picture changes. */
export const BANNER_VERSION = 1;

export function bannerUrl(baseUrl: string, banner: Banner): string {
  return `${baseUrl.replace(/\/+$/, "")}${TELEGRAM_ASSETS_PATH}/banner-${banner}.jpg?v=${BANNER_VERSION}`;
}

/**
 * The options every send and edit uses. Without a public address for the
 * pictures (a local run), or for a message with no banner, there is no preview at all.
 */
export function sendOptions(message: OutMessage, bannerBaseUrl?: string | null) {
  const preview =
    message.banner && bannerBaseUrl
      ? { url: bannerUrl(bannerBaseUrl, message.banner), prefer_large_media: true, show_above_text: true }
      : { is_disabled: true };
  return {
    parse_mode: "HTML" as const,
    link_preview_options: preview,
    ...(message.keyboard ? { reply_markup: message.keyboard } : {}),
  };
}
