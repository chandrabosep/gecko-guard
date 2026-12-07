import type { HandlerInput } from "ask-sdk-core";

/**
 * A progressive response: a short line Alexa says straight away ("I'm on it")
 * while the skill is still working on the real answer. It is posted to Alexa's
 * directive service with the token that came in the request. It does not buy
 * more time: the real answer still has to be back within Alexa's limit.
 */

/** Alexa's API hosts (North America, Europe, Far East). Nothing is posted anywhere else, whatever a request claims. */
const ALEXA_API_RE = /^https:\/\/api(\.[a-z]{2,4})?\.amazonalexa\.com$/;
const PROGRESS_TIMEOUT_MS = 2_000;

export type ProgressSender = (input: HandlerInput, speech: string) => Promise<void>;

export function createProgressSender(fetchFn: typeof fetch = fetch): ProgressSender {
  return async (input, speech) => {
    const system = input.requestEnvelope.context?.System;
    const requestId = input.requestEnvelope.request?.requestId;
    const endpoint = system?.apiEndpoint?.replace(/\/+$/, "");
    const token = system?.apiAccessToken;
    if (!endpoint || !token || !requestId || !ALEXA_API_RE.test(endpoint)) return;
    const res = await fetchFn(`${endpoint}/v1/directives`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ header: { requestId }, directive: { type: "VoicePlayer.Speak", speech } }),
      signal: AbortSignal.timeout(PROGRESS_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Alexa's directive service answered ${res.status}`);
  };
}
