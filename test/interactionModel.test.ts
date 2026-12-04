import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { QUERY_SLOT, QUESTION_CARRIERS, QUESTION_INTENT, QUESTION_INTENT_NAMES, routeQuestion } from "../src/alexa/questions.js";
import { INTENTS } from "../src/alexa/skill.js";
import { isGenericReportPhrase } from "../src/alexa/slots.js";
import { COMMAND_WORDS, SLOT_FORM_RE } from "../src/alexa/tokenHints.js";
import { isMintAddress } from "../src/resolve/classify.js";

/**
 * Checks the Alexa interaction model files the way the developer console's
 * build step would, so a broken model is caught here and not after pasting it
 * into the console: well-formed JSON, every {slot} in a sample exists on its
 * intent, every slot type is defined, no duplicate samples, allowed characters.
 */

const here = dirname(fileURLToPath(import.meta.url));
const SKILL_PACKAGE = join(here, "..", "alexa", "skill-package");
const MODELS = join(SKILL_PACKAGE, "interactionModels", "custom");
const LOCALES = ["en-US", "en-IN"] as const;

interface Slot {
  name: string;
  type: string;
}
interface Intent {
  name: string;
  slots?: Slot[];
  samples?: string[];
}
interface SlotValue {
  id?: string;
  name: { value: string; synonyms?: string[] };
}
interface SlotType {
  name: string;
  values: SlotValue[];
}
interface Model {
  interactionModel: { languageModel: { invocationName: string; intents: Intent[]; types: SlotType[] } };
}

function read(locale: string): string {
  return readFileSync(join(MODELS, `${locale}.json`), "utf8");
}

function load(locale: string): Model["interactionModel"]["languageModel"] {
  return (JSON.parse(read(locale)) as Model).interactionModel.languageModel;
}

const slotRefs = (sample: string) => [...sample.matchAll(/\{([^}]*)\}/g)].map((m) => m[1] ?? "");
/** Sample utterances: lower-case words, apostrophes, and periods for spelled letters; slots in braces; no digits. */
const SAMPLE_RE = /^(\{[A-Za-z_]+\}|[a-z]+('[a-z]+)?\.?)( (\{[A-Za-z_]+\}|[a-z]+('[a-z]+)?\.?))*$/;
/** Slot values and synonyms: the same alphabet, no braces. The generator writes to the same rule. */
const VALUE_RE = SLOT_FORM_RE;
/** TOKEN ids come from the CoinGecko API: a coin id ("jupiter-exchange-solana"), or a mint address for an unlisted token. */
const COIN_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
/** Alexa: an interaction model may be 1.5 MB. */
const MODEL_SIZE_LIMIT = 1.5 * 1024 * 1024;

describe.each(LOCALES)("interaction model %s", (locale) => {
  const model = load(locale);
  const intents = new Map(model.intents.map((i) => [i.name, i]));
  const types = new Map(model.types.map((t) => [t.name, t]));
  const custom = model.intents.filter((i) => !i.name.startsWith("AMAZON."));

  it("is well-formed JSON with the expected top-level shape", () => {
    expect(() => JSON.parse(read(locale))).not.toThrow();
    expect(Object.keys(JSON.parse(read(locale)) as object)).toEqual(["interactionModel"]);
    expect(Array.isArray(model.intents)).toBe(true);
    expect(Array.isArray(model.types)).toBe(true);
  });

  it('has the invocation name "gecko guard", which follows Alexa\'s naming rules', () => {
    expect(model.invocationName).toBe("gecko guard");
    expect(model.invocationName).toMatch(/^[a-z][a-z'. ]*$/);
    const words = model.invocationName.split(" ");
    expect(words.length).toBeGreaterThanOrEqual(2);
    for (const banned of ["alexa", "amazon", "echo", "computer", "skill", "app", "ask", "tell", "open", "launch", "the", "a", "an", "to", "for"]) {
      expect(words).not.toContain(banned);
    }
  });

  it("has an intent for every handler in the skill, and the built-ins the handlers rely on", () => {
    for (const name of [...Object.values(INTENTS), ...QUESTION_INTENT_NAMES]) expect(intents.has(name), name).toBe(true);
    for (const name of ["AMAZON.HelpIntent", "AMAZON.CancelIntent", "AMAZON.StopIntent", "AMAZON.FallbackIntent", "AMAZON.YesIntent", "AMAZON.NoIntent", "AMAZON.NavigateHomeIntent", "AMAZON.RepeatIntent"]) {
      expect(intents.has(name), name).toBe(true);
    }
    expect(new Set(model.intents.map((i) => i.name)).size).toBe(model.intents.length);
  });

  it("has no intent the skill does not handle", () => {
    const handled = new Set<string>([...Object.values(INTENTS), ...QUESTION_INTENT_NAMES]);
    expect(custom.map((i) => i.name).filter((name) => !handled.has(name))).toEqual([]);
  });

  it("every {slot} used in a sample utterance is declared on that intent", () => {
    const problems: string[] = [];
    for (const intent of model.intents) {
      const declared = new Set((intent.slots ?? []).map((s) => s.name));
      for (const sample of intent.samples ?? []) {
        for (const ref of slotRefs(sample)) {
          if (!declared.has(ref)) problems.push(`${intent.name}: "${sample}" uses {${ref}}, which the intent does not declare`);
        }
        if ((sample.match(/[{}]/g)?.length ?? 0) !== slotRefs(sample).length * 2) problems.push(`${intent.name}: "${sample}" has unbalanced braces`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("every declared slot is used by at least one sample, and never twice in the same sample", () => {
    const problems: string[] = [];
    for (const intent of custom) {
      const used = new Set<string>();
      for (const sample of intent.samples ?? []) {
        const refs = slotRefs(sample);
        if (new Set(refs).size !== refs.length) problems.push(`${intent.name}: "${sample}" repeats a slot`);
        refs.forEach((r) => used.add(r));
      }
      for (const slot of intent.slots ?? []) if (!used.has(slot.name)) problems.push(`${intent.name}: slot {${slot.name}} is never used`);
    }
    expect(problems).toEqual([]);
  });

  it("every slot type is a built-in or is defined in the model, and every defined type is used", () => {
    const usedTypes = new Set<string>();
    for (const intent of model.intents) {
      for (const slot of intent.slots ?? []) {
        usedTypes.add(slot.type);
        expect(slot.type.startsWith("AMAZON.") || types.has(slot.type), `${intent.name}.${slot.name}: ${slot.type}`).toBe(true);
        expect(slot.name).toMatch(/^[A-Za-z_]+$/);
      }
    }
    for (const type of types.keys()) expect(usedTypes.has(type), `slot type ${type} is unused`).toBe(true);
    expect(new Set(model.types.map((t) => t.name)).size).toBe(model.types.length);
  });

  it("declares every built-in intent it uses exactly as Amazon names it", () => {
    const known = ["Cancel", "Help", "Stop", "NavigateHome", "Fallback", "Yes", "No", "Repeat"].map((n) => `AMAZON.${n}Intent`);
    expect(model.intents.map((i) => i.name).filter((n) => n.startsWith("AMAZON.") && !known.includes(n))).toEqual([]);
    for (const intent of model.intents.filter((i) => i.name.startsWith("AMAZON."))) expect(intent.slots ?? [], intent.name).toEqual([]);
  });

  it("uses the slots the handlers read: token (TOKEN), amount (AMAZON.NUMBER), currency (CURRENCY), portion (PORTION)", () => {
    const slotsOf = (name: string) => Object.fromEntries((intents.get(name)?.slots ?? []).map((s) => [s.name, s.type]));
    expect(slotsOf(INTENTS.ask)).toEqual({ token: "TOKEN" });
    expect(slotsOf(INTENTS.buy)).toEqual({ amount: "AMAZON.NUMBER", currency: "CURRENCY", token: "TOKEN" });
    expect(slotsOf(INTENTS.sell)).toEqual({ amount: "AMAZON.NUMBER", currency: "CURRENCY", portion: "PORTION", token: "TOKEN" });
    expect(slotsOf(INTENTS.portfolio)).toEqual({});
    expect(slotsOf(INTENTS.link)).toEqual({});
    expect(slotsOf(INTENTS.repeatCode)).toEqual({});
    expect(slotsOf(INTENTS.sendReport)).toEqual({ token: "TOKEN" });
    for (const name of QUESTION_INTENT_NAMES) expect(slotsOf(name), name).toEqual({ [QUERY_SLOT]: "AMAZON.SearchQuery" });
  });

  it("uses AMAZON.SearchQuery only on the question intents, one slot per intent and per sample, always behind a carrier phrase", () => {
    // Amazon's rules for the type: at most one per intent, no other slot in the same utterance, and never the whole utterance.
    for (const intent of model.intents) {
      const search = (intent.slots ?? []).filter((s) => s.type === "AMAZON.SearchQuery");
      if (!QUESTION_INTENT_NAMES.includes(intent.name)) {
        expect(search, intent.name).toEqual([]);
        continue;
      }
      expect(intent.slots, intent.name).toEqual([{ name: QUERY_SLOT, type: "AMAZON.SearchQuery" }]);
      for (const sample of intent.samples ?? []) {
        expect(slotRefs(sample), sample).toEqual([QUERY_SLOT]);
        expect(sample, sample).toMatch(/^[a-z][a-z' ]* \{query\}$/);
      }
    }
  });

  it("each question intent's sample is its carrier, so the skill can put the carrier back in front of what Alexa heard", () => {
    for (const [name, carrier] of Object.entries(QUESTION_CARRIERS)) {
      const samples = intents.get(name)?.samples ?? [];
      if (name === QUESTION_INTENT) {
        // Carriers with no meaning of their own, including the ones the brief names.
        for (const sample of ["question {query}", "i have a question {query}", "help me understand {query}"]) expect(samples, sample).toContain(sample);
        expect(samples.length).toBeGreaterThanOrEqual(5);
      } else {
        expect(samples, name).toEqual([`${carrier} {query}`]);
      }
    }
    // The carriers people start most questions with.
    for (const carrier of ["what", "what's", "how", "why", "which", "who", "when", "is", "are", "should", "can", "could", "do", "does", "tell me", "show me", "compare", "explain", "find"]) {
      expect(Object.values(QUESTION_CARRIERS), carrier).toContain(carrier);
    }
  });

  it("no catch-all carrier is a phrase the fixed intents start with, apart from sentences the skill hands back to them", () => {
    // "give me {query}" and "send {query}" would swallow "give me a code" and "send the report": they are not carriers.
    const carriers = Object.values(QUESTION_CARRIERS).filter((c) => c !== "");
    for (const banned of ["give me", "send", "link", "buy", "sell", "repeat", "say", "connect", "pair", "share", "check", "yes", "no", "stop", "cancel", "help"]) {
      expect(carriers, banned).not.toContain(banned);
    }
    // A fixed sentence that does begin with a carrier ("what's the code") is an exact sample, which Alexa prefers.
    // If Alexa files it under a catch-all anyway, the skill sends it to the intent that owns it, never to the agent.
    const fixed: Array<[string, string]> = [
      [INTENTS.repeatCode, "code"],
      [INTENTS.portfolio, "portfolio"],
      [INTENTS.sendReport, "send_report"],
      [INTENTS.link, "link"],
      ["AMAZON.RepeatIntent", "repeat"],
    ];
    const startsWithCarrier = (sample: string) => carriers.some((c) => sample.startsWith(`${c} `));
    let checked = 0;
    for (const [name, kind] of fixed) {
      for (const sample of (intents.get(name)?.samples ?? []).filter((s) => !s.includes("{") && startsWithCarrier(s))) {
        expect(routeQuestion(sample).kind, `"${sample}" (${name})`).toBe(kind);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(15);
    // Trades with a polite opener are orders too.
    for (const intent of [intents.get(INTENTS.buy), intents.get(INTENTS.sell)]) {
      for (const sample of intent?.samples ?? []) expect(startsWithCarrier(sample), sample).toBe(false);
    }
  });

  it("sample utterances use only allowed characters: lower-case words, no digits, no punctuation", () => {
    const bad = model.intents.flatMap((i) => (i.samples ?? []).filter((s) => !SAMPLE_RE.test(s)).map((s) => `${i.name}: "${s}"`));
    expect(bad).toEqual([]);
  });

  it("no sample utterance appears twice, within or across intents", () => {
    // Two samples that differ only in slot names are the same utterance to Alexa.
    const shape = (sample: string, intent: Intent) =>
      sample.replace(/\{([^}]*)\}/g, (_, name: string) => `{${intent.slots?.find((s) => s.name === name)?.type ?? name}}`);
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const intent of model.intents) {
      for (const sample of intent.samples ?? []) {
        const key = shape(sample, intent);
        const first = seen.get(key);
        if (first) dupes.push(`"${sample}" in ${intent.name} duplicates ${first}`);
        else seen.set(key, `"${sample}" in ${intent.name}`);
      }
    }
    expect(dupes).toEqual([]);
  });

  it("custom intents have sample utterances, including the ones the brief names", () => {
    // A question intent with a carrier of its own has exactly that one sample (checked above).
    for (const intent of custom.filter((i) => !QUESTION_INTENT_NAMES.includes(i.name) || i.name === QUESTION_INTENT)) {
      expect(intent.samples?.length ?? 0, intent.name).toBeGreaterThanOrEqual(5);
    }
    const ask = intents.get(INTENTS.ask)?.samples ?? [];
    for (const sample of ["is {token} safe", "tell me about {token}", "what is {token}"]) expect(ask).toContain(sample);
    expect(intents.get(INTENTS.buy)?.samples).toContain("buy {amount} {currency} of {token}");
    expect(intents.get(INTENTS.sell)?.samples).toContain("sell {amount} {currency} of {token}");
    expect(intents.get(INTENTS.link)?.samples).toContain("link my telegram");
  });

  it("AskTokenIntent covers the ways people actually asked, with and without the word token", () => {
    const ask = intents.get(INTENTS.ask)?.samples ?? [];
    for (const sample of [
      "what do you think about {token}",
      "what do you think about {token} token",
      "what about {token}",
      "tell me about {token} token",
      "how is {token} doing",
      "check {token}",
      "{token} token",
      "{token}",
      "is {token} a scam",
      "is {token} legit",
      "should i buy {token}",
    ]) {
      expect(ask, sample).toContain(sample);
    }
    expect(ask.length).toBeGreaterThanOrEqual(60);
  });

  it("'should i buy' asks for an opinion: it is not a buy order", () => {
    const buy = intents.get(INTENTS.buy)?.samples ?? [];
    const sell = intents.get(INTENTS.sell)?.samples ?? [];
    expect([...buy, ...sell].filter((s) => /\bshould\b/.test(s))).toEqual([]);
    expect((intents.get(INTENTS.ask)?.samples ?? []).filter((s) => s.startsWith("should i ")).length).toBeGreaterThanOrEqual(3);
  });

  it("SendReportIntent covers sending the last report, a named one, and saying the account is now linked", () => {
    const send = intents.get(INTENTS.sendReport)?.samples ?? [];
    for (const sample of [
      "send the report to my telegram",
      "send it to my phone",
      "send the {token} report to my telegram",
      "i have linked telegram send the report",
      "i have connected to gecko guard in telegram send the {token} report to my telegram",
      "to send the report to my telegram",
    ]) {
      expect(send, sample).toContain(sample);
    }
    // Most ways of saying it need no token: the skill uses the last one discussed.
    expect(send.filter((s) => !s.includes("{token}")).length).toBeGreaterThanOrEqual(10);
  });

  it("the pairing code can be asked for again in plain words, and 'repeat' has extra phrasings", () => {
    const code = intents.get(INTENTS.repeatCode)?.samples ?? [];
    for (const sample of ["what's the code", "what was the code", "repeat the code"]) expect(code, sample).toContain(sample);
    expect(intents.get("AMAZON.RepeatIntent")?.samples).toContain("say that again");
    // Asking for the code again must not be mistaken for asking for a new one.
    const link = new Set(intents.get(INTENTS.link)?.samples ?? []);
    expect(code.filter((s) => link.has(s))).toEqual([]);
  });

  it("slot values have unique ids, and no two values of a type share a spoken form", () => {
    const problems: string[] = [];
    for (const type of model.types) {
      const ids = new Set<string>();
      const spoken = new Map<string, string>();
      for (const value of type.values) {
        const id = value.id ?? "";
        if (type.name === "TOKEN") {
          if (!COIN_ID_RE.test(id) && !isMintAddress(id)) problems.push(`TOKEN: id "${id}" is neither a CoinGecko coin id nor a mint address`);
        } else if (!/^[A-Z0-9_]+$/.test(id)) problems.push(`${type.name}: id "${id}" should be upper-case letters, digits or underscores`);
        if (/\s/.test(id) || id.length > 100) problems.push(`${type.name}: id "${id}" has a space or is too long`);
        if (ids.has(id)) problems.push(`${type.name}: duplicate id ${id}`);
        ids.add(id);
        for (const form of [value.name.value, ...(value.name.synonyms ?? [])]) {
          if (!VALUE_RE.test(form)) problems.push(`${type.name}/${id}: "${form}" has characters Alexa does not accept`);
          if (form.length > 140) problems.push(`${type.name}/${id}: "${form}" is longer than 140 characters`);
          const other = spoken.get(form);
          if (other) problems.push(`${type.name}: "${form}" is listed under both ${other} and ${id}`);
          spoken.set(form, id);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("TOKEN is generated from CoinGecko API data: many values, sorted by id, none typed by hand", () => {
    // pnpm alexa:sync-tokens rewrites these values, so nothing here names a token: only what the generator guarantees.
    const values = types.get("TOKEN")?.values ?? [];
    expect(values.length).toBeGreaterThanOrEqual(50);
    const ids = values.map((v) => v.id ?? "");
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    for (const value of values) {
      const synonyms = value.name.synonyms ?? [];
      expect(synonyms, value.id).not.toContain(value.name.value);
      expect(new Set(synonyms).size, value.id).toBe(synonyms.length);
      expect(synonyms.length, value.id).toBeLessThanOrEqual(10);
    }
    expect(Buffer.byteLength(read(locale))).toBeLessThan(MODEL_SIZE_LIMIT);
  });

  it("no TOKEN value is a bare word that the skill's own phrases use, which would pull commands into the slot", () => {
    const forms = (types.get("TOKEN")?.values ?? []).flatMap((v) => [v.name.value, ...(v.name.synonyms ?? [])]);
    for (const word of ["send", "me", "buy", "sell", "link", "repeat", "check", "report", "code", "telegram"]) expect(forms, word).not.toContain(word);
    const phraseWords = new Set<string>(COMMAND_WORDS);
    for (const intent of model.intents) {
      for (const sample of intent.samples ?? []) {
        for (const word of sample.replace(/\{[^}]*\}/g, " ").split(/\s+/)) if (word !== "") phraseWords.add(word.replace(/\.$/, ""));
      }
    }
    expect(forms.filter((form) => !form.includes(" ") && phraseWords.has(form.replace(/\.$/, "")))).toEqual([]);
  });

  it("SendReportIntent only takes {token} right next to the word report, so 'send the report to my telegram' cannot fill it", () => {
    // "send {token} to my telegram" once put "the report" in the slot, and a token was looked up that nobody had named.
    const samples = intents.get(INTENTS.sendReport)?.samples ?? [];
    const withToken = samples.filter((sample) => sample.includes("{token}"));
    expect(withToken.length).toBeGreaterThanOrEqual(10);
    expect(withToken.filter((sample) => !/\{token\} report\b|\breport (for|on) \{token\}/.test(sample))).toEqual([]);
    for (const sample of ["send {token} to my telegram", "send {token} to my phone"]) expect(samples, sample).not.toContain(sample);
    // The sentences said without a token are exact samples of their own.
    for (const sample of ["send the report to my telegram", "send the report to my phone", "send it to my telegram", "send that to my telegram", "send the full report"]) {
      expect(samples, sample).toContain(sample);
    }
  });

  it("no TOKEN value is made only of words the skill reads as 'what was just said' in a send request", () => {
    const forms = (types.get("TOKEN")?.values ?? []).flatMap((v) => [v.name.value, ...(v.name.synonyms ?? [])]);
    expect(forms.filter((form) => isGenericReportPhrase(form))).toEqual([]);
  });

  it("the pronunciation aliases file holds ways of saying a name, and every one for a token in the model is used", () => {
    const file = JSON.parse(readFileSync(join(SKILL_PACKAGE, "..", "token-pronunciations.json"), "utf8")) as { about: string; aliases: Record<string, string[]> };
    expect(Object.keys(file)).toEqual(["about", "aliases"]);
    expect(file.about).toMatch(/NOT token data/);
    // Small on purpose: anything a rule can derive from the API's name or ticker does not belong in it.
    expect(Object.keys(file.aliases).length).toBeLessThanOrEqual(25);
    const values = new Map((types.get("TOKEN")?.values ?? []).map((v) => [v.id ?? "", [v.name.value, ...(v.name.synonyms ?? [])]]));
    const everyForm = new Set([...values.values()].flat());
    for (const [id, aliases] of Object.entries(file.aliases)) {
      expect(COIN_ID_RE.test(id) || isMintAddress(id), id).toBe(true);
      for (const alias of aliases) {
        expect(alias, `${id}: ${alias}`).toMatch(VALUE_RE);
        // Present for its own token, unless a better-known token already says it that way.
        if (values.has(id)) expect(values.get(id)?.includes(alias) || everyForm.has(alias), `${id}: ${alias}`).toBe(true);
      }
    }
  });

  it("CURRENCY covers rupees, dollars, USDC and SOL with the ids the handlers map", () => {
    const currency = types.get("CURRENCY");
    expect(currency?.values.map((v) => v.id).sort()).toEqual(["INR", "SOL", "USD", "USDC"]);
    expect(currency?.values.find((v) => v.id === "INR")?.name.value).toBe("rupees");
    expect(types.get("PORTION")?.values.map((v) => v.id).sort()).toEqual(["ALL", "HALF", "QUARTER"]);
  });
});

describe("skill package", () => {
  it("en-IN is an exact copy of en-US", () => {
    expect(read("en-IN")).toBe(read("en-US"));
  });

  it("skill.json is a manifest template with a placeholder endpoint and no real host or id", () => {
    const text = readFileSync(join(SKILL_PACKAGE, "skill.json"), "utf8");
    const manifest = (JSON.parse(text) as { manifest: Record<string, any> }).manifest;
    expect(manifest["apis"].custom.endpoint).toEqual({ uri: "https://YOUR-PUBLIC-HOST/alexa", sslCertificateType: "Wildcard" });
    expect(Object.keys(manifest["publishingInformation"].locales).sort()).toEqual(["en-IN", "en-US"]);
    expect(text).not.toMatch(/amzn1\.ask\.skill\./);
    // Example phrases must be real sample utterances behind the invocation name.
    const model = load("en-US");
    const samples = new Set(model.intents.flatMap((i) => i.samples ?? []));
    for (const locale of Object.values(manifest["publishingInformation"].locales) as Array<{ examplePhrases: string[] }>) {
      expect(locale.examplePhrases[0]).toBe("Alexa, open gecko guard");
      for (const phrase of locale.examplePhrases.slice(1)) {
        const said = phrase.replace(/^Alexa, ask gecko guard /, "");
        const matches = [...samples].some((s) => new RegExp(`^${s.replace(/\{[^}]+\}/g, "[a-z ]+")}$`).test(said));
        expect(matches, phrase).toBe(true);
      }
    }
  });
});
