import Anthropic from "@anthropic-ai/sdk";
import type { RiskReason, RiskReport } from "../risk/types.js";
import { describeLlmError, type Llm } from "./client.js";

/**
 * Turns the deterministic risk report into a short, friendly paragraph.
 *
 * The LLM only rephrases. It gets the finished sentences from the risk engine
 * and nothing else, and its answer is thrown away (template used instead) if
 * it contains any number that was not in those sentences.
 */

export interface ExplanationInput {
  /** Display name, e.g. "Bonk (BONK)". */
  tokenLabel: string;
  report: RiskReport;
}

export interface Explanation {
  text: string;
  source: "llm" | "template";
}

const MAX_WORDS = 120;

const CLOSING: Record<RiskReport["verdict"], string> = {
  green: "Any token can still lose value, so only use money you can afford to lose.",
  yellow: "If you go ahead, keep the amount small.",
  red: "Tokens that look like this often end with people losing their money.",
};

const OPENING: Record<RiskReport["verdict"], string> = {
  green: "looks okay on the checks we ran.",
  yellow: "has a few things to be careful about.",
  red: "shows serious warning signs.",
};

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function pickReasons(report: RiskReport): RiskReason[] {
  const flagged = report.reasons.filter((r) => r.level === "critical" || r.level === "danger" || r.level === "caution");
  if (flagged.length > 0) return flagged;
  const unknown = report.reasons.filter((r) => r.level === "unknown");
  if (report.verdict !== "green" && unknown.length > 0) return unknown;
  return report.reasons.filter((r) => r.level === "good");
}

/** Deterministic explanation built only from the report's own sentences. */
export function templateExplanation(input: ExplanationInput): string {
  const { report } = input;
  const parts = [`${input.tokenLabel} ${OPENING[report.verdict]}`];
  const closing = CLOSING[report.verdict];
  let words = wordCount(parts[0] ?? "") + wordCount(closing);
  let used = 0;
  for (const r of pickReasons(report)) {
    const cost = wordCount(r.text);
    if (used >= 3 || words + cost > MAX_WORDS) continue;
    parts.push(r.text);
    words += cost;
    used++;
  }
  parts.push(closing);
  return parts.join(" ");
}

// ------------------------------------------------------------ number guard

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

function normalizeNumber(raw: string): string {
  let n = raw.replace(/,/g, "");
  if (n.includes(".")) n = n.replace(/0+$/, "").replace(/\.$/, "");
  return n.replace(/^0+(?=\d)/, "");
}

export function numbersIn(text: string): Set<string> {
  return new Set((text.match(NUMBER_RE) ?? []).map(normalizeNumber));
}

/** Numbers in `candidate` that do not appear anywhere in `source`. */
export function inventedNumbers(candidate: string, source: string): string[] {
  const allowed = numbersIn(source);
  return [...numbersIn(candidate)].filter((n) => !allowed.has(n));
}

// ------------------------------------------------------------------- LLM

const SYSTEM = `You write for Gecko Guard, a Telegram assistant that helps people who are new to crypto judge a Solana token.

You will get a JSON object with the token's name, our verdict, and a list of checked facts. Rewrite it as one short, friendly explanation for someone who has never bought crypto.

Rules:
- Use only the facts in the JSON. Do not add facts, causes, history, predictions or opinions of your own.
- Copy every number exactly as it is written, including symbols such as $, K, M and %. Do not round, convert or combine numbers, and do not write any number that is not in the JSON.
- Start from the verdict, then give the two or three facts that matter most for it. Facts marked "not_checked" are things we could not check; mention them only if they matter, and say they could not be checked.
- No jargon. Avoid words such as liquidity, mint authority, freeze authority, market cap, FDV, LP and rug pull; say what they mean instead.
- Do not tell the reader to buy or sell. Do not promise that anything is safe.
- Under 110 words. Plain text only: no markdown, no bullet points, no emoji, no headings, no links.`;

/** Models where the skill-recommended server-side refusal fallback applies. */
const FALLBACK_CAPABLE = new Set(["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-5", "claude-fable-5-1", "claude-fable-5-2"]);

function factsPayload(input: ExplanationInput): string {
  const { report } = input;
  const label: Record<RiskReport["verdict"], string> = {
    green: "green: no major warning signs found",
    yellow: "yellow: be careful",
    red: "red: serious warning signs",
  };
  return JSON.stringify(
    {
      token: input.tokenLabel,
      verdict: label[report.verdict],
      summary: report.headline,
      warning_signs: report.reasons.filter((r) => r.level === "critical" || r.level === "danger").map((r) => r.text),
      cautions: report.reasons.filter((r) => r.level === "caution").map((r) => r.text),
      good_signs: report.reasons.filter((r) => r.level === "good").map((r) => r.text),
      other_facts: report.reasons.filter((r) => r.level === "info").map((r) => r.text),
      not_checked: report.reasons.filter((r) => r.level === "unknown").map((r) => r.text),
    },
    null,
    2,
  );
}

function textOf(content: ReadonlyArray<{ type: string }>): string {
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text)
    .join("")
    .trim();
}

async function callModel(llm: Llm, payload: string, timeoutMs: number): Promise<string | null> {
  const base = {
    model: llm.explainModel,
    max_tokens: 2048,
    output_config: { effort: "low" as const },
    system: SYSTEM,
    messages: [{ role: "user" as const, content: payload }],
  };
  const requestOptions = { timeout: timeoutMs, maxRetries: 1 };

  if (FALLBACK_CAPABLE.has(llm.explainModel)) {
    try {
      // Server-side refusal fallback (beta): if a safety classifier declines the
      // request, the API re-runs it on a fallback model inside the same call.
      const response = await llm.client.beta.messages.create(
        { ...base, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
        requestOptions,
      );
      if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return null;
      return textOf(response.content) || null;
    } catch (err) {
      // If the beta parameter itself is rejected, retry once on the stable endpoint.
      if (!(err instanceof Anthropic.BadRequestError)) throw err;
    }
  }

  const response = await llm.client.messages.create(base, requestOptions);
  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return null;
  return textOf(response.content) || null;
}

export interface ExplainOptions {
  llm: Llm | null;
  timeoutMs?: number;
  onLlmError?: (message: string) => void;
  onRejected?: (reason: string) => void;
}

/** LLM explanation when available and clean; otherwise the template. Never throws. */
export async function explainReport(input: ExplanationInput, options: ExplainOptions): Promise<Explanation> {
  const fallback: Explanation = { text: templateExplanation(input), source: "template" };
  if (!options.llm) return fallback;

  const payload = factsPayload(input);
  let text: string | null;
  try {
    text = await callModel(options.llm, payload, options.timeoutMs ?? 12_000);
  } catch (err) {
    options.onLlmError?.(describeLlmError(err));
    return fallback;
  }
  if (!text) return fallback;

  const invented = inventedNumbers(text, payload);
  if (invented.length > 0) {
    options.onRejected?.(`explanation contained numbers not in the facts: ${invented.join(", ")}`);
    return fallback;
  }
  if (wordCount(text) > MAX_WORDS + 30) {
    options.onRejected?.("explanation was too long");
    return fallback;
  }
  return { text, source: "llm" };
}
