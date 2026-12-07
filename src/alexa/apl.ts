import type { HandlerInput } from "ask-sdk-core";
import type { Directive } from "ask-sdk-model";
import type { CheckedToken, ToolDisplay, TrendingRow } from "../agent/tools.js";
import { formatChangePct, formatUsd, shortAddress } from "../format.js";
import { qrPath } from "./qr.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import type { RiskReport, Verdict } from "../risk/types.js";
import { tokenLabel } from "../service.js";
import type { TokenFacts } from "../types.js";

/**
 * One visual card, shown on screen-enabled devices (Echo Show, the developer
 * console's Hub simulator) while Alexa speaks the same answer. Voice-only
 * devices never see this: `supportsApl` gates every call site.
 *
 * One shared APL layout serves every card kind (welcome, verdict, portfolio,
 * trending); only the data differs. A part the data leaves out is not drawn.
 */

/** A coloured pill: a verdict, a risk level, a 24h change. */
export interface CardTag {
  text: string;
  /** Text colour, #rrggbb. */
  color: string;
  /** Fill, #rrggbbaa. */
  background: string;
}

/** One number in the row of tiles under the header. */
export interface CardStat {
  label: string;
  value: string;
  /** A change beside the value, e.g. +4.2%. */
  delta?: string;
  deltaColor?: string;
}

export interface CardRow {
  label: string;
  value?: string;
  /** Small muted text before the icon: a rank. */
  lead?: string;
  /** Token image URL (https). */
  icon?: string;
  /** Letter drawn in the icon's place when there is no image. */
  initial?: string;
  tag?: CardTag;
}

/** A Telegram pairing code, drawn large, with a QR code that opens the bot with the code already filled in. */
export interface CardPair {
  /** The command the code follows: "/link". */
  command: string;
  /** The code, one character per tile. */
  digits: string[];
  /** How long the code lasts. */
  note: string;
  qr?: { size: number; path: string; caption: string };
}

export interface CardData {
  title: string;
  subtitle?: string;
  icon?: string;
  initial?: string;
  badge?: CardTag;
  stats?: CardStat[];
  rows: CardRow[];
  /** Artwork (https URL) behind the whole card, its subject on the right. The text then keeps to the left. */
  art?: string;
  pair?: CardPair;
  /** A paragraph under the header: an answer that has no list or numbers to show. */
  body?: string;
}

/**
 * Dark green, after Coingecko's own dark theme and its gecko green. Colours
 * only: no Coingecko logo or artwork is used.
 */
export const THEME = {
  background: "#0B1811",
  surface: "#13261B",
  line: "#22402F",
  text: "#F1F7F3",
  muted: "#8FA99A",
  green: "#8DC63F",
  yellow: "#F2C230",
  red: "#FF6B5E",
  neutral: "#A9BCB1",
} as const;

/** A pill in `color`, filled with the same colour at about 16%. */
function tag(text: string, color: string): CardTag {
  return { text, color, background: `${color}29` };
}

const VERDICT_COLOR: Record<Verdict, string> = {
  green: THEME.green,
  yellow: THEME.yellow,
  red: THEME.red,
};

const LEVEL_TAG: Record<string, CardTag> = {
  critical: tag("HIGH RISK", THEME.red),
  danger: tag("RISK", THEME.red),
  caution: tag("CAUTION", THEME.yellow),
  unknown: tag("UNKNOWN", THEME.neutral),
  info: tag("INFO", THEME.neutral),
  good: tag("GOOD", THEME.green),
};

/** Green for a rise, red for a fall, neutral for flat or unknown. */
function changeColor(change: string): string {
  if (change.startsWith("+")) return THEME.green;
  if (change.startsWith("-")) return THEME.red;
  return THEME.neutral;
}

/** The letter shown where a token has no image. */
function initialOf(name: string | null | undefined): string {
  const letter = (name ?? "").match(/[\p{L}\p{N}]/u)?.[0];
  return letter ? letter.toUpperCase() : "?";
}

/** An image URL an Alexa device will load: https only. Coingecko answers "missing.png" for a token with no image. */
function imageOf(url: string | null | undefined): string | undefined {
  return typeof url === "string" && /^https:\/\/[^\s]+$/.test(url) ? url : undefined;
}

/**
 * True for a screen-enabled device. This has to be the declared
 * `supportedInterfaces["Alexa.Presentation.APL"]`, not just the presence of
 * `context.Viewport`: Alexa's platform rejects the whole response ("There was
 * a problem with the requested skill's response") if an APL directive is sent
 * to a device that did not declare the interface. A device only declares it
 * once "Alexa Presentation Language" is switched on for the skill (console:
 * Build, Interfaces); until then even a Hub profile sends Viewport data
 * without the interface, and gets no card.
 */
export function supportsApl(input: HandlerInput): boolean {
  const supported = input.requestEnvelope.context?.System?.device?.supportedInterfaces;
  return Boolean(supported && "Alexa.Presentation.APL" in supported);
}

/** Whether this card is worth putting on screen (a bare title would not be). */
export function hasContent(card: CardData): boolean {
  return card.rows.length > 0 || (card.stats?.length ?? 0) > 0 || card.pair !== undefined || (card.body ?? "") !== "";
}

type VerdictFacts = Pick<TokenFacts, "name" | "symbol" | "mint" | "priceUsd" | "liquidityUsd" | "volume24hUsd"> & Partial<Pick<TokenFacts, "priceChange24hPct" | "imageUrl">>;

export function verdictCard(input: { facts: VerdictFacts; report: RiskReport }, sameNameCount: number): CardData {
  const { facts, report } = input;
  const subtitle = sameNameCount > 1 ? `The most established of ${sameNameCount} tokens with this name` : `Solana token · ${shortAddress(facts.mint)}`;

  const stats: CardStat[] = [];
  if (facts.priceUsd !== null) {
    const change = facts.priceChange24hPct === null || facts.priceChange24hPct === undefined ? null : formatChangePct(facts.priceChange24hPct);
    stats.push({ label: "PRICE", value: formatUsd(facts.priceUsd), ...(change ? { delta: change, deltaColor: changeColor(change) } : {}) });
  }
  if (facts.liquidityUsd !== null) stats.push({ label: "LIQUIDITY", value: formatUsd(facts.liquidityUsd) });
  if (facts.volume24hUsd !== null) stats.push({ label: "24H VOLUME", value: formatUsd(facts.volume24hUsd) });

  const rows: CardRow[] = report.reasons.slice(0, 3).map((reason) => ({
    label: sentenceCase(reason.short),
    tag: LEVEL_TAG[reason.level] ?? tag(reason.level.toUpperCase(), THEME.neutral),
  }));

  const icon = imageOf(facts.imageUrl);
  return {
    title: tokenLabel(facts),
    subtitle,
    ...(icon ? { icon } : {}),
    initial: initialOf(facts.symbol ?? facts.name),
    badge: tag(VERDICT_DISPLAY[report.verdict].label, VERDICT_COLOR[report.verdict]),
    stats,
    rows,
  };
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function portfolioCard(summary: {
  totalUsd: number | null;
  count: number;
  top: ReadonlyArray<{ name: string; valueUsd: number | null; imageUrl?: string | null }>;
}): CardData {
  const stats: CardStat[] = [
    ...(summary.totalUsd === null ? [] : [{ label: "TOTAL VALUE", value: formatUsd(summary.totalUsd) }]),
    { label: "HOLDINGS", value: String(summary.count) },
  ];
  const rows: CardRow[] = summary.top.slice(0, 8).map((h) => {
    const icon = imageOf(h.imageUrl);
    return { label: h.name, value: h.valueUsd === null ? "unknown" : formatUsd(h.valueUsd), ...(icon ? { icon } : {}), initial: initialOf(h.name) };
  });
  return { title: "Your wallet", subtitle: rows.length > 0 ? "Largest holdings first" : "Solana wallet", initial: "W", stats, rows };
}

/** `imageOfMint` gives a trending token's image, when the caller has one. */
export function trendingCard(tokens: readonly TrendingRow[], imageOfMint?: (mint: string) => string | null | undefined): CardData {
  const rows: CardRow[] = tokens.slice(0, 8).map((t) => {
    const icon = imageOf(imageOfMint?.(t.contract_address));
    return {
      lead: String(t.rank),
      label: t.token,
      value: t.price,
      ...(icon ? { icon } : {}),
      initial: initialOf(t.token),
      tag: tag(t.change_24h, changeColor(t.change_24h)),
    };
  });
  return { title: "Trending on Solana", subtitle: "Attention, not safety — not a verdict", rows };
}

/** A list a tool prepared for the screen (src/agent/tools.ts): top coins of a kind, movers, tokens sharing a name, a price history. */
export function displayCard(display: ToolDisplay): CardData {
  const icon = imageOf(display.imageUrl);
  return {
    title: display.title,
    ...(display.subtitle ? { subtitle: display.subtitle } : {}),
    ...(icon ? { icon } : display.imageUrl !== undefined ? { initial: initialOf(display.title) } : {}),
    ...(display.stats?.length
      ? { stats: display.stats.slice(0, 3).map((s) => ({ label: s.label, value: s.value, ...(s.change ? { delta: s.change, deltaColor: changeColor(s.change) } : {}) })) }
      : {}),
    rows: display.rows.slice(0, 8).map((row) => {
      const rowIcon = imageOf(row.imageUrl);
      const pill = row.change ? tag(row.change, changeColor(row.change)) : row.tag ? tag(row.tag, THEME.green) : undefined;
      return {
        ...(row.rank !== undefined ? { lead: String(row.rank) } : {}),
        label: row.label,
        ...(row.value ? { value: row.value } : {}),
        ...(rowIcon ? { icon: rowIcon } : {}),
        // A row of a coin list gets a letter when its picture is missing; a plain fact row gets no icon at all.
        ...(row.imageUrl !== undefined ? { initial: initialOf(row.label) } : {}),
        ...(pill ? { tag: pill } : {}),
      };
    }),
  };
}

/** Two to four tokens the risk engine rated in one answer, side by side. */
export function compareCard(checked: ReadonlyArray<Pick<CheckedToken, "assessed">>): CardData {
  return {
    title: "Risk comparison",
    subtitle: "Gecko Guard's own rating, not financial advice",
    rows: checked.slice(0, 4).map(({ assessed: { facts, report } }) => {
      const icon = imageOf(facts.imageUrl);
      return {
        label: tokenLabel(facts),
        ...(facts.priceUsd !== null ? { value: formatUsd(facts.priceUsd) } : {}),
        ...(icon ? { icon } : {}),
        initial: initialOf(facts.symbol ?? facts.name),
        tag: tag(VERDICT_DISPLAY[report.verdict].label, VERDICT_COLOR[report.verdict]),
      };
    }),
  };
}

/** An answer with nothing to tabulate: the question as the heading, the answer as text. */
export function textCard(question: string, answer: string): CardData {
  return { title: "Gecko Guard", subtitle: sentenceCase(question.trim()).slice(0, 80), initial: "G", rows: [], body: answer.trim() };
}

/**
 * The card for an answer to a free-form question, so the screen always
 * changes with the answer. In order: the trending list, the verdict for one
 * token, a comparison of several, a list a tool prepared, and otherwise the
 * answer as text.
 */
export function answerCard(options: {
  question: string;
  /** The answer as it is spoken. */
  spoken: string;
  checked: readonly CheckedToken[];
  trendingTokens?: readonly TrendingRow[] | undefined;
  display?: ToolDisplay | undefined;
  imageOfMint?: (mint: string) => string | null | undefined;
}): CardData {
  if (options.trendingTokens?.length) return trendingCard(options.trendingTokens, options.imageOfMint);
  const [only] = options.checked;
  if (only && options.checked.length === 1) return verdictCard(only.assessed, only.sameNameCount);
  if (options.checked.length > 1) return compareCard(options.checked);
  if (options.display && (options.display.rows.length > 0 || (options.display.stats?.length ?? 0) > 0)) return displayCard(options.display);
  return textCard(options.question, options.spoken);
}

/** Where src/server.ts serves the pictures in web/alexa. */
const ASSETS_PATH = "/assets/alexa";

/**
 * What the screen shows when the skill opens, in place of Alexa's stock title
 * screen: a few things to say, which the skill deals from its deck so they
 * differ from one opening to the next (src/alexa/suggest.ts). With
 * `assetBaseUrl` (this server's public origin) it carries the gecko mark and,
 * behind everything, the hackathon's two cubes; without, a letter stands in
 * for the mark.
 */
export function welcomeCard(options: {
  linked: boolean;
  assetBaseUrl?: string | undefined;
  /** Things to say, lower-case with no closing punctuation, each with its kind. */
  examples?: ReadonlyArray<{ say: string; kind: string }> | undefined;
}): CardData {
  const say = (label: string, kind: string): CardRow => ({ label: `“${label}”`, tag: tag(kind, THEME.green) });
  const base = options.assetBaseUrl?.replace(/\/+$/, "");
  const asked = (text: string): string => `${sentenceCase(text)}${QUESTION_START_RE.test(text) ? "?" : ""}`;
  // The wallet is always there to ask about, whatever the API has or has not given.
  const examples = options.examples?.length ? options.examples : [{ say: "what's in my wallet", kind: "WALLET" }];
  return {
    title: "Gecko Guard",
    subtitle: "Safety checks for Solana tokens. Try saying:",
    initial: "G",
    ...(base ? { icon: `${base}${ASSETS_PATH}/gecko.png`, art: `${base}${ASSETS_PATH}/hero.jpg` } : {}),
    rows: [...examples.slice(0, 4).map((example) => say(asked(example.say), example.kind)), ...(options.linked ? [] : [say("Link my Telegram", "PHONE")])],
  };
}

/**
 * The pairing code on a screen: the message to send, the code in tiles, and,
 * when the bot's username is known, a QR code a phone can scan instead of
 * typing. The QR opens `telegram.me/<bot>?start=link_<code>` (the same as t.me, which some networks block), which the bot treats
 * exactly like `/link <code>`.
 */
export function pairCard(options: { code: string; botUsername?: string | undefined; expires: string; assetBaseUrl?: string | undefined }): CardData {
  const base = options.assetBaseUrl?.replace(/\/+$/, "");
  const bot = options.botUsername ? `@${options.botUsername}` : "the Gecko Guard bot";
  const qr = options.botUsername ? qrPath(`https://telegram.me/${options.botUsername}?start=link_${options.code}`) : null;
  return {
    title: "Link your Telegram",
    subtitle: `Send this message to ${bot}`,
    initial: "G",
    ...(base ? { icon: `${base}${ASSETS_PATH}/gecko.png` } : {}),
    rows: [],
    pair: {
      command: "/link",
      digits: [...options.code],
      note: `Works once. Expires ${options.expires}.`,
      ...(qr ? { qr: { ...qr, caption: "Or scan with your phone" } } : {}),
    },
  };
}

/** A sentence that opens with one of these is written with a question mark. */
const QUESTION_START_RE = /^(is|are|what|what's|how|should|which|why|who|when|where|can|does|do|will)\b/i;

/**
 * A round token picture. The image sits over a circle carrying the token's
 * first letter, which shows when there is no image.
 */
const TOKEN_ICON = {
  parameters: ["iconSource", "iconInitial", "iconSize"],
  item: {
    type: "Container",
    width: "${iconSize}",
    height: "${iconSize}",
    items: [
      {
        type: "Frame",
        width: "${iconSize}",
        height: "${iconSize}",
        borderRadius: "${iconSize / 2}",
        backgroundColor: THEME.line,
        item: {
          type: "Text",
          when: "${!iconSource}",
          width: "${iconSize}",
          height: "${iconSize}",
          text: "${iconInitial}",
          textAlign: "center",
          textAlignVertical: "center",
          fontSize: "${iconSize * 0.46}",
          fontWeight: "700",
          color: THEME.green,
        },
      },
      {
        type: "Image",
        when: "${iconSource}",
        position: "absolute",
        left: 0,
        top: 0,
        width: "${iconSize}",
        height: "${iconSize}",
        source: "${iconSource}",
        scale: "best-fill",
        borderRadius: "${iconSize / 2}",
      },
    ],
  },
};

/** A small rounded label. */
const PILL = {
  parameters: ["pillText", "pillColor", "pillBackground", "pillSize"],
  item: {
    type: "Frame",
    backgroundColor: "${pillBackground}",
    borderRadius: "${pillSize}",
    paddingLeft: "${pillSize * 0.75}",
    paddingRight: "${pillSize * 0.75}",
    paddingTop: "${pillSize * 0.3}",
    paddingBottom: "${pillSize * 0.3}",
    item: { type: "Text", text: "${pillText}", fontSize: "${pillSize}", fontWeight: "700", color: "${pillColor}", maxLines: 1 },
  },
};

/** Name of the QR graphic inside the document. */
const PAIR_QR = "pairQr";

/**
 * The one APL layout every card kind renders through; only `datasources.card`
 * differs.
 *
 * Three things here are easy to get wrong, and each fails silently on a device:
 * - The `payload` parameter is bound to the WHOLE datasources object, so the
 *   card is read as `payload.card.*`, never `payload.*`.
 * - A Container has no `backgroundColor`; only a Frame paints one.
 * - Padding given in percent is ignored. Use dp, or vw/vh for the page edges.
 */
function document(data: CardData): Record<string, unknown> {
  const qr = data.pair?.qr;
  return {
    type: "APL",
    version: "1.6",
    layouts: { TokenIcon: TOKEN_ICON, Pill: PILL },
    // The QR code changes with every pairing code, so it is written into the document itself.
    ...(qr
      ? { graphics: { [PAIR_QR]: { type: "AVG", version: "1.1", width: qr.size, height: qr.size, items: [{ type: "path", pathData: qr.path, fill: "#07110C" }] } } }
      : {}),
    mainTemplate: {
      parameters: ["payload"],
      item: {
        type: "Frame",
        width: "100vw",
        height: "100vh",
        backgroundColor: THEME.background,
        item: {
          type: "Container",
          width: "100vw",
          height: "100vh",
          items: [
            {
              type: "Image",
              when: "${payload.card.art}",
              position: "absolute",
              left: 0,
              top: 0,
              width: "100vw",
              height: "100vh",
              source: "${payload.card.art}",
              scale: "best-fill",
              // The subject is on the right; a narrower screen loses the empty left.
              align: "right",
            },
            // A gecko-green line across the top.
            { type: "Frame", width: "100vw", height: 4, backgroundColor: THEME.green },
            {
              type: "Container",
              // With an illustration, the text keeps the left of the screen.
              width: "${payload.card.art ? '58vw' : '100vw'}",
              grow: 1,
              shrink: 1,
              paddingLeft: "5vw",
              paddingRight: "${payload.card.art ? '0vw' : '5vw'}",
              paddingTop: "4vh",
              paddingBottom: "4vh",
              items: [
                // Brand line.
                {
                  type: "Container",
                  width: "100%",
                  direction: "row",
                  alignItems: "center",
                  justifyContent: "spaceBetween",
                  items: [
                    { type: "Text", text: "GECKO GUARD", fontSize: 15, fontWeight: "700", letterSpacing: 2, color: THEME.green },
                    { type: "Text", text: "Data provided by Coingecko", fontSize: 15, color: THEME.muted },
                  ],
                },
                // Header: picture, name, verdict.
                {
                  type: "Container",
                  width: "100%",
                  direction: "row",
                  alignItems: "center",
                  paddingTop: 18,
                  items: [
                    {
                      type: "TokenIcon",
                      when: "${payload.card.icon || payload.card.initial}",
                      iconSource: "${payload.card.icon}",
                      iconInitial: "${payload.card.initial}",
                      iconSize: 60,
                    },
                    {
                      type: "Container",
                      spacing: 18,
                      grow: 1,
                      shrink: 1,
                      items: [
                        { type: "Text", text: "${payload.card.title}", fontSize: 32, fontWeight: "700", color: THEME.text, maxLines: 1 },
                        { type: "Text", when: "${payload.card.subtitle}", text: "${payload.card.subtitle}", fontSize: 19, color: THEME.muted, maxLines: 1, paddingTop: 2 },
                      ],
                    },
                    {
                      type: "Pill",
                      when: "${payload.card.badge}",
                      spacing: 16,
                      pillText: "${payload.card.badge.text}",
                      pillColor: "${payload.card.badge.color}",
                      pillBackground: "${payload.card.badge.background}",
                      pillSize: 20,
                    },
                  ],
                },
                // Key numbers, as equal tiles.
                {
                  type: "Container",
                  when: "${payload.card.stats && payload.card.stats.length > 0}",
                  width: "100%",
                  direction: "row",
                  paddingTop: 20,
                  data: "${payload.card.stats}",
                  items: [
                    {
                      type: "Frame",
                      width: "${100 / length}%",
                      shrink: 1,
                      spacing: 14,
                      backgroundColor: THEME.surface,
                      borderRadius: 14,
                      borderWidth: 1,
                      borderColor: THEME.line,
                      paddingLeft: 18,
                      paddingRight: 18,
                      paddingTop: 12,
                      paddingBottom: 14,
                      item: {
                        type: "Container",
                        items: [
                          { type: "Text", text: "${data.label}", fontSize: 14, fontWeight: "700", letterSpacing: 1, color: THEME.muted, maxLines: 1 },
                          {
                            type: "Container",
                            direction: "row",
                            alignItems: "end",
                            paddingTop: 4,
                            items: [
                              { type: "Text", text: "${data.value}", fontSize: 27, fontWeight: "700", color: THEME.text, maxLines: 1, shrink: 1 },
                              { type: "Text", when: "${data.delta}", text: "${data.delta}", fontSize: 17, fontWeight: "700", color: "${data.deltaColor}", maxLines: 1, spacing: 10, paddingBottom: 3 },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
                // An answer in words.
                {
                  type: "Text",
                  when: "${payload.card.body}",
                  width: "100%",
                  text: "${payload.card.body}",
                  fontSize: "5.6vh",
                  color: THEME.text,
                  paddingTop: "4vh",
                  maxLines: 7,
                },
                // A pairing code: the message to send on the left, the QR code on the right.
                {
                  type: "Container",
                  when: "${payload.card.pair}",
                  width: "100%",
                  grow: 1,
                  shrink: 1,
                  direction: "row",
                  alignItems: "center",
                  paddingTop: 12,
                  items: [
                    {
                      type: "Container",
                      grow: 1,
                      shrink: 1,
                      items: [
                        {
                          type: "Container",
                          direction: "row",
                          alignItems: "center",
                          items: [
                            { type: "Text", text: "${payload.card.pair.command}", fontSize: "9vh", fontWeight: "700", color: THEME.green },
                            {
                              type: "Container",
                              direction: "row",
                              spacing: 16,
                              shrink: 1,
                              data: "${payload.card.pair.digits}",
                              items: [
                                {
                                  type: "Frame",
                                  width: "6.2vw",
                                  height: "17vh",
                                  spacing: 8,
                                  shrink: 1,
                                  backgroundColor: THEME.surface,
                                  borderColor: "#8DC63F66",
                                  borderWidth: 2,
                                  borderRadius: 14,
                                  item: { type: "Text", width: "100%", height: "100%", text: "${data}", fontSize: "10vh", fontWeight: "700", color: THEME.text, textAlign: "center", textAlignVertical: "center" },
                                },
                              ],
                            },
                          ],
                        },
                        { type: "Text", text: "${payload.card.pair.note}", fontSize: "4vh", color: THEME.muted, paddingTop: "4vh" },
                      ],
                    },
                    {
                      type: "Container",
                      when: "${payload.card.pair.qr && viewport.shape != 'round'}",
                      alignItems: "center",
                      spacing: 24,
                      items: [
                        {
                          type: "Frame",
                          backgroundColor: "#FFFFFF",
                          borderColor: THEME.green,
                          borderWidth: 3,
                          borderRadius: 18,
                          padding: 8,
                          item: { type: "VectorGraphic", source: PAIR_QR, width: "46vh", height: "46vh", scale: "best-fit" },
                        },
                        { type: "Text", text: "${payload.card.pair.qr.caption}", fontSize: "3.4vh", color: THEME.muted, paddingTop: 8 },
                      ],
                    },
                  ],
                },
                // The list.
                {
                  type: "Sequence",
                  when: "${payload.card.rows.length > 0}",
                  width: "100%",
                  grow: 1,
                  shrink: 1,
                  spacing: "${payload.card.art ? 18 : 10}",
                  scrollDirection: "vertical",
                  data: "${payload.card.rows}",
                  items: [
                    {
                      type: "Container",
                      width: "100%",
                      // Over artwork each row is a glass chip; on the plain card, a ruled line.
                      paddingBottom: "${payload.card.art ? 10 : 0}",
                      items: [
                        { type: "Frame", when: "${payload.card.art}", position: "absolute", left: 0, top: 0, right: 0, bottom: 10, backgroundColor: "#FFFFFF12", borderColor: "#FFFFFF24", borderWidth: 1, borderRadius: 16 },
                        {
                          type: "Container",
                          width: "100%",
                          direction: "row",
                          alignItems: "center",
                          paddingTop: 11,
                          paddingBottom: 11,
                          paddingLeft: "${payload.card.art ? 20 : 0}",
                          paddingRight: "${payload.card.art ? 14 : 0}",
                          items: [
                            { type: "Text", when: "${data.lead}", text: "${data.lead}", width: 26, fontSize: 19, fontWeight: "700", color: THEME.muted },
                            {
                              type: "TokenIcon",
                              when: "${data.icon || data.initial}",
                              spacing: 6,
                              iconSource: "${data.icon}",
                              iconInitial: "${data.initial}",
                              iconSize: 38,
                            },
                            { type: "Text", text: "${data.label}", fontSize: 23, color: THEME.text, maxLines: 1, grow: 1, shrink: 1, spacing: 14 },
                            { type: "Text", when: "${data.value}", text: "${data.value}", fontSize: 23, fontWeight: "700", color: THEME.text, textAlign: "right", maxLines: 1, spacing: 16 },
                            {
                              type: "Pill",
                              when: "${data.tag}",
                              spacing: 14,
                              pillText: "${data.tag.text}",
                              pillColor: "${data.tag.color}",
                              pillBackground: "${data.tag.background}",
                              pillSize: 16,
                            },
                          ],
                        },
                        { type: "Frame", when: "${!payload.card.art}", width: "100%", height: 1, backgroundColor: THEME.line },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    },
  };
}

export function cardDirective(data: CardData): Directive {
  return {
    type: "Alexa.Presentation.APL.RenderDocument",
    token: "geckoGuardCard",
    document: document(data),
    datasources: { card: data },
  } as Directive;
}
