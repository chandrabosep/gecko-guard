import type { Skill } from "ask-sdk-core";
import type { RequestEnvelope, ResponseEnvelope } from "ask-sdk-model";

/**
 * Hand-built Alexa request envelopes, shaped like the ones the Alexa service
 * posts to a custom skill (Request and Response JSON Reference). They are
 * synthetic: nothing here was captured from a real device.
 */

export const TEST_SKILL_ID = "amzn1.ask.skill.00000000-0000-4000-8000-000000000000";
export const TEST_USER_ID = "amzn1.ask.account.TESTUSER";

/** A slot as Alexa would send it. */
export type SlotSpec =
  /** Words only, no entity resolution (built-in types such as AMAZON.NUMBER). */
  | string
  /**
   * Custom slot type: what was heard, and the value of ours it matched (or `match: null` for no match).
   * `dynamic` adds the second authority Alexa sends once the skill has loaded dynamic entities:
   * the entity that matched, or null when none did.
   */
  | { heard: string; match: { id: string; name: string } | null; dynamic?: { id: string; name: string } | null };

export interface EnvelopeOptions {
  userId?: string;
  skillId?: string;
  /** True for the first request of a session ("Alexa, ask Gecko Guard ..."). */
  newSession?: boolean;
  attributes?: Record<string, unknown>;
  locale?: string;
  /** Defaults to now, which is what the timestamp check needs. */
  timestamp?: string;
  /** True for a screen-enabled device (Echo Show, the developer console's Hub simulator). */
  apl?: boolean;
}

function authorityJson(authority: string, match: { id: string; name: string } | null) {
  return {
    authority,
    status: { code: match ? "ER_SUCCESS_MATCH" : "ER_SUCCESS_NO_MATCH" },
    ...(match ? { values: [{ value: { name: match.name, id: match.id } }] } : {}),
  };
}

function slotJson(name: string, spec: SlotSpec) {
  if (typeof spec === "string") return { name, value: spec, confirmationStatus: "NONE" };
  const type = name.toUpperCase();
  return {
    name,
    value: spec.heard,
    confirmationStatus: "NONE",
    resolutions: {
      // The interaction model's values first, then the dynamic entities, each under its own authority.
      resolutionsPerAuthority: [
        authorityJson(`amzn1.er-authority.echo-sdk.${TEST_SKILL_ID}.${type}`, spec.match),
        ...(spec.dynamic !== undefined ? [authorityJson(`amzn1.er-authority.echo-sdk.dynamic.${TEST_SKILL_ID}.${type}`, spec.dynamic)] : []),
      ],
    },
  };
}

function wrap(request: Record<string, unknown>, options: EnvelopeOptions, withSession: boolean): RequestEnvelope {
  const application = { applicationId: options.skillId ?? TEST_SKILL_ID };
  const user = { userId: options.userId ?? TEST_USER_ID };
  return {
    version: "1.0",
    ...(withSession
      ? {
          session: {
            new: options.newSession ?? false,
            sessionId: "amzn1.echo-api.session.TEST",
            application,
            attributes: options.attributes ?? {},
            user,
          },
        }
      : {}),
    context: {
      System: {
        application,
        user,
        device: { deviceId: "amzn1.ask.device.TEST", supportedInterfaces: options.apl ? { "Alexa.Presentation.APL": {} } : {} },
        apiEndpoint: "https://api.amazonalexa.com",
        apiAccessToken: "test-token-not-real",
      },
    },
    request: {
      requestId: "amzn1.echo-api.request.TEST",
      timestamp: options.timestamp ?? new Date().toISOString(),
      locale: options.locale ?? "en-US",
      ...request,
    },
  } as unknown as RequestEnvelope;
}

export function launchRequest(options: EnvelopeOptions = {}): RequestEnvelope {
  return wrap({ type: "LaunchRequest" }, { newSession: true, ...options }, true);
}

export function intentRequest(name: string, slots: Record<string, SlotSpec> = {}, options: EnvelopeOptions = {}): RequestEnvelope {
  const slotMap = Object.fromEntries(Object.entries(slots).map(([slot, spec]) => [slot, slotJson(slot, spec)]));
  return wrap({ type: "IntentRequest", dialogState: "STARTED", intent: { name, confirmationStatus: "NONE", slots: slotMap } }, options, true);
}

export function sessionEndedRequest(reason = "USER_INITIATED", options: EnvelopeOptions = {}): RequestEnvelope {
  return wrap({ type: "SessionEndedRequest", reason }, options, true);
}

/** A slot value our TOKEN / CURRENCY / PORTION type matched. */
export const matched = (heard: string, id: string, name = heard): SlotSpec => ({ heard, match: { id, name } });
/** A dynamic entity matched. `inModel` is what the interaction model's own values matched for the same words, if anything. */
export const dynamicMatch = (heard: string, id: string, name = heard, inModel: { id: string; name: string } | null = null): SlotSpec => ({
  heard,
  match: inModel,
  dynamic: { id, name },
});
/** Words Alexa heard for a custom slot that matched none of our values. */
export const unmatched = (heard: string): SlotSpec => ({ heard, match: null });

export interface Reply {
  envelope: ResponseEnvelope;
  /** The SSML Alexa would speak, without the <speak> wrapper. */
  ssml: string;
  /** The speech with all markup removed, entities decoded. */
  text: string;
  reprompt: string;
  /** true = session closed, false = microphone left open for a reply. */
  ended: boolean;
  attributes: Record<string, unknown>;
  card: { title?: string; content?: string } | undefined;
}

function plain(ssml: string): string {
  return ssml
    .replace(/<[^>]+>/g, "")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function speechOf(speech: unknown): string {
  const ssml = (speech as { ssml?: string } | undefined)?.ssml ?? "";
  return ssml.replace(/^<speak>/, "").replace(/<\/speak>$/, "");
}

export async function invoke(skill: Skill, envelope: RequestEnvelope): Promise<Reply> {
  const out = await skill.invoke(envelope);
  const ssml = speechOf(out.response.outputSpeech);
  const reprompt = plain(speechOf(out.response.reprompt?.outputSpeech));
  return {
    envelope: out,
    ssml,
    text: plain(ssml),
    reprompt,
    // Alexa keeps listening only when there is a reprompt and the session was not closed.
    ended: out.response.shouldEndSession === true || (out.response.shouldEndSession === undefined && reprompt === ""),
    attributes: out.sessionAttributes ?? {},
    card: out.response.card as Reply["card"],
  };
}
