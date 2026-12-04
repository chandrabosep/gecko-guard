import type { Verdict } from "./types.js";

/** How a verdict is shown in text. One place, so the cards and the agent's tool results cannot drift apart. */
export const VERDICT_DISPLAY: Record<Verdict, { emoji: string; label: string }> = {
  green: { emoji: "🟢", label: "Looks okay" },
  yellow: { emoji: "🟡", label: "Be careful" },
  red: { emoji: "🔴", label: "High risk" },
};
