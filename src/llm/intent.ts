import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { describeLlmError, type Llm } from "./client.js";
import { parseIntentRegex, quickIntent } from "./intentRegex.js";
import { CURRENCIES, INTENT_TYPES, type Intent } from "./types.js";

/**
 * Structured-output schema. Forced tool_choice is rejected on current models,
 * so this uses `output_config.format` via `messages.parse` with zod.
 * Every field is required and nullable, as strict schemas need.
 */
const IntentSchema = z.object({
  type: z.enum(INTENT_TYPES),
  token: z.string().nullable().describe("Ticker, name or contract address exactly as the user wrote it, e.g. BONK. null if none."),
  other_token: z.string().nullable().describe("Second token when the user compares two. Otherwise null."),
  amount: z.number().nullable().describe("Amount the user gave, as a number. 'half' is 50 with currency PERCENT. null if none."),
  currency: z
    .enum(CURRENCIES)
    .nullable()
    .describe("Unit of the amount: USD dollars, INR rupees, EUR euros, GBP pounds, SOL, USDC, PERCENT of a holding, or TOKEN for units of the token itself."),
});

const SYSTEM = `You classify one message sent to a Solana token-safety assistant for beginners.

Types:
- explain: the user asks about ONE token: is it safe, is it a scam, what is it, should they buy it, or they only send a name, ticker or contract address.
- compare: the user asks to compare two tokens.
- question: any other question about crypto, Solana, tokens or wallets: how a token's price has moved over time, why it moved, what is trending or popular, top gainers, how something works, what a term means, how to stay safe, or a question about several tokens.
- buy: the user gives an instruction to buy a token.
- sell: the user gives an instruction to sell a token.
- portfolio: the user asks about their own holdings or balance.
- help: greetings, or questions about what the assistant can do.
- unknown: anything else, including topics that have nothing to do with crypto.

A question such as "should I buy BONK?" is explain, because it asks for an opinion and is not an order.
Copy the token text from the message. Never invent a token or an amount. Use null for anything the message does not contain.`;

export interface ParseIntentOptions {
  llm: Llm | null;
  onLlmError?: (message: string) => void;
  timeoutMs?: number;
}

async function parseIntentWithLlm(llm: Llm, text: string, timeoutMs: number): Promise<Intent | null> {
  const response = await llm.client.messages.parse(
    {
      model: llm.intentModel,
      // Thinking shares the output budget, so leave room even for a tiny answer.
      max_tokens: 1024,
      output_config: { effort: "low", format: zodOutputFormat(IntentSchema) },
      system: SYSTEM,
      messages: [{ role: "user", content: text }],
    },
    { timeout: timeoutMs, maxRetries: 1 },
  );
  if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return null;
  const parsed = response.parsed_output;
  if (!parsed) return null;

  const intent: Intent = { type: parsed.type, source: "llm" };
  const token = parsed.token?.trim();
  if (token) intent.token = token;
  const other = parsed.other_token?.trim();
  if (other) intent.otherToken = other;
  if (parsed.amount !== null && Number.isFinite(parsed.amount) && parsed.amount > 0) {
    intent.amount = parsed.amount;
    if (parsed.currency) intent.currency = parsed.currency;
  }
  return intent;
}

/**
 * Free text -> intent.
 *   1. obvious messages (a ticker, an address) skip the LLM
 *   2. Claude with structured output, when a key is configured
 *   3. regex fallback (no key, refusal, timeout, any API error)
 */
export async function parseIntent(text: string, options: ParseIntentOptions): Promise<Intent> {
  const quick = quickIntent(text);
  if (quick) return quick;
  if (!options.llm) return parseIntentRegex(text);
  try {
    const intent = await parseIntentWithLlm(options.llm, text, options.timeoutMs ?? 8_000);
    if (intent) return intent;
  } catch (err) {
    options.onLlmError?.(describeLlmError(err));
  }
  return parseIntentRegex(text);
}
