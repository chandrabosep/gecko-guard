import type { HandlerInput } from "ask-sdk-core";
import type { Directive } from "ask-sdk-model";
import type { TrendingRow } from "../agent/tools.js";
import { formatUsd } from "../format.js";
import { VERDICT_DISPLAY } from "../risk/labels.js";
import type { RiskReport, Verdict } from "../risk/types.js";
import { tokenLabel } from "../service.js";
import type { TokenFacts } from "../types.js";

/**
 * One visual card, shown on screen-enabled devices (Echo Show, the developer
 * console's Hub simulator) while Alexa speaks the same answer. Voice-only
 * devices never see this: `supportsApl` gates every call site.
 *
 * One shared APL layout serves all three card kinds (verdict, portfolio,
 * trending); only the data differs.
 */

export interface CardRow {
  label: string;
  value: string;
}

export interface CardData {
  title: string;
  subtitle?: string;
  badgeColor?: string;
  rows: CardRow[];
}

const BADGE_COLOR: Record<Verdict, string> = {
  green: "#2ecc71",
  yellow: "#f1c40f",
  red: "#e74c3c",
};

const LEVEL_TAG: Record<string, string> = {
  critical: "HIGH RISK",
  danger: "RISK",
  caution: "CAUTION",
  unknown: "UNKNOWN",
  info: "INFO",
  good: "GOOD",
};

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

/** Whether this card is worth putting on screen (an empty row list would just show a title). */
export function hasContent(card: CardData): boolean {
  return card.rows.length > 0;
}

export function verdictCard(input: { facts: Pick<TokenFacts, "name" | "symbol" | "mint" | "priceUsd" | "liquidityUsd" | "volume24hUsd">; report: RiskReport }, sameNameCount: number): CardData {
  const { facts, report } = input;
  const display = VERDICT_DISPLAY[report.verdict];
  const subtitle = sameNameCount > 1 ? `${display.label} — the most established of ${sameNameCount} tokens with this name` : display.label;

  const rows: CardRow[] = [];
  if (facts.priceUsd !== null) rows.push({ label: "Price", value: formatUsd(facts.priceUsd) });
  if (facts.liquidityUsd !== null) rows.push({ label: "Liquidity", value: formatUsd(facts.liquidityUsd) });
  if (facts.volume24hUsd !== null) rows.push({ label: "24h volume", value: formatUsd(facts.volume24hUsd) });
  for (const reason of report.reasons.slice(0, 3)) rows.push({ label: reason.short, value: LEVEL_TAG[reason.level] ?? reason.level.toUpperCase() });

  return { title: tokenLabel(facts), subtitle, badgeColor: BADGE_COLOR[report.verdict], rows };
}

export function portfolioCard(summary: { totalUsd: number | null; count: number; top: ReadonlyArray<{ name: string; valueUsd: number | null }> }): CardData {
  const subtitle = summary.totalUsd === null ? `${summary.count} holdings` : `${formatUsd(summary.totalUsd)} across ${summary.count} holding${summary.count === 1 ? "" : "s"}`;
  const rows: CardRow[] = summary.top.slice(0, 8).map((h) => ({ label: h.name, value: h.valueUsd === null ? "unknown" : formatUsd(h.valueUsd) }));
  return { title: "Your wallet", subtitle, rows };
}

export function trendingCard(tokens: readonly TrendingRow[]): CardData {
  const rows: CardRow[] = tokens.slice(0, 8).map((t) => ({ label: `${t.rank}. ${t.token}`, value: `${t.price}  ${t.change_24h}` }));
  return { title: "Trending on Solana", subtitle: "Attention, not safety — not a verdict", rows };
}

/**
 * The one APL layout every card kind renders through; only `datasources.card`
 * differs.
 *
 * Two things here are easy to get wrong and both give a silent black screen:
 * - The `payload` parameter is bound to the WHOLE datasources object, so the
 *   card is read as `payload.card.*`, never `payload.*`.
 * - A Container has no `backgroundColor`; only a Frame paints one.
 */
function document(): Record<string, unknown> {
  return {
    type: "APL",
    version: "1.6",
    mainTemplate: {
      parameters: ["payload"],
      item: {
        type: "Frame",
        width: "100%",
        height: "100%",
        backgroundColor: "#15181c",
        item: {
          type: "Container",
          width: "100%",
          height: "100%",
          paddingLeft: "5%",
          paddingRight: "5%",
          paddingTop: "4%",
          paddingBottom: "4%",
          items: [
            {
              type: "Container",
              direction: "row",
              alignItems: "center",
              items: [
                {
                  type: "Frame",
                  width: 28,
                  height: 28,
                  borderRadius: 14,
                  backgroundColor: "${payload.card.badgeColor}",
                  when: "${payload.card.badgeColor != null}",
                },
                {
                  type: "Text",
                  text: "${payload.card.title}",
                  fontSize: "32dp",
                  color: "#ffffff",
                  fontWeight: "700",
                  paddingLeft: "16dp",
                  maxLines: 1,
                  shrink: 1,
                },
              ],
            },
            {
              type: "Text",
              text: "${payload.card.subtitle}",
              when: "${payload.card.subtitle != null}",
              fontSize: "22dp",
              color: "#aab4bd",
              paddingTop: "8dp",
              paddingBottom: "16dp",
            },
            {
              type: "Sequence",
              width: "100%",
              grow: 1,
              shrink: 1,
              scrollDirection: "vertical",
              data: "${payload.card.rows}",
              items: [
                {
                  type: "Container",
                  width: "100%",
                  direction: "row",
                  justifyContent: "spaceBetween",
                  paddingTop: "10dp",
                  paddingBottom: "10dp",
                  items: [
                    { type: "Text", text: "${data.label}", fontSize: "24dp", color: "#d3dae0", maxLines: 1, grow: 1, shrink: 1 },
                    { type: "Text", text: "${data.value}", fontSize: "24dp", color: "#ffffff", fontWeight: "700", textAlign: "right", paddingLeft: "16dp" },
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
    document: document(),
    datasources: { card: data },
  } as Directive;
}
