import { describe, expect, it } from "vitest";
import {
  buildSlotValues,
  COMMAND_WORDS,
  countForms,
  hintForms,
  isBlockedName,
  isPronounceable,
  numberWords,
  SLOT_FORM_RE,
  spokenForm,
  tickerForms,
  type HintSource,
} from "../src/alexa/tokenHints.js";

/**
 * The rules that turn a token's name and ticker (from the Coingecko API) into
 * the things people might say to Alexa. The tokens below are examples of
 * shapes of names, not a list the code knows about.
 */

describe("numberWords", () => {
  it.each([
    ["0", "zero"],
    ["2", "two"],
    ["16", "sixteen"],
    ["84", "eighty four"],
    ["100", "one hundred"],
    ["404", "four hundred four"],
    ["500", "five hundred"],
    ["6900", "six thousand nine hundred"],
    ["2049", "two thousand forty nine"],
    ["1000000", "one million"],
    ["420069", "four hundred twenty thousand sixty nine"],
  ])("%s -> %s", (digits, words) => {
    expect(numberWords(digits)).toBe(words);
  });

  it("reads a leading zero or a very long number digit by digit", () => {
    expect(numberWords("007")).toBe("zero zero seven");
    expect(numberWords("1234567890")).toBe("one two three four five six seven eight nine zero");
    expect(numberWords("12a")).toBe("");
  });
});

describe("spokenForm", () => {
  it.each([
    ["Bonk", "bonk"],
    ["dogwifhat", "dogwifhat"],
    ["OFFICIAL TRUMP", "official trump"],
    ["Pudgy Penguins", "pudgy penguins"],
    ["  Moo   Deng ", "moo deng"],
    ["Jelly-My-Jelly", "jelly my jelly"],
    ["OP_CAT", "op cat"],
    ["Not in Employment, Education, or Training", "not in employment education or training"],
  ])("plain names: %s -> %s", (name, form) => {
    expect(spokenForm(name)).toBe(form);
  });

  it.each([
    ["ai16z", "ai sixteen z."],
    ["SPX6900", "s. p. x. six thousand nine hundred"],
    ["USD1", "usd one"],
    ["BB84", "b. b. eighty four"],
    ["SP500 xStock", "s. p. five hundred xstock"],
    ["iShares 20+ Year Treasury Bond ETF", "ishares twenty plus year treasury bond etf"],
    ["Web 2.0", "web two point zero"],
  ])("digits become words: %s -> %s", (name, form) => {
    expect(spokenForm(name)).toBe(form);
  });

  it.each([
    ["Pump.fun", "pump dot fun"],
    ["io.net", "io dot net"],
    ["USD.AI", "usd dot ai"],
    ["Hims & Hers Health", "hims and hers health"],
    ["S&P 500", "s. and p. five hundred"],
    ["100% Real", "one hundred percent real"],
    ["$WIF", "wif"],
    ["USDPT | Western Union", "usdpt western union"],
    ["Mr. Miggles", "mr miggles"],
  ])("symbols become words or are dropped: %s -> %s", (name, form) => {
    expect(spokenForm(name)).toBe(form);
  });

  it.each([
    ["Jupiter Perps LP", "jupiter perps l. p."],
    ["Alchemist AI", "alchemist a. i."],
    ["Ondo US Dollar Yield", "ondo u. s. dollar yield"],
    ["Coinbase Wrapped BTC", "coinbase wrapped b. t. c."],
    ["tBTC", "t. b. t. c."],
    ["Ondo Short-Term U.S. Government Bond Fund", "ondo short term u. s. government bond fund"],
    ["Act I : The AI Prophecy", "act i the a. i. prophecy"],
  ])("initials are spelled the way Alexa writes letters: %s -> %s", (name, form) => {
    expect(spokenForm(name)).toBe(form);
  });

  it("leaves short words alone when they can be said, or when the whole name is in capitals", () => {
    expect(spokenForm("BOOK OF MEME")).toBe("book of meme");
    expect(spokenForm("PAX Gold")).toBe("pax gold");
    expect(spokenForm("PayPal USD")).toBe("paypal usd");
    expect(spokenForm("cat in a dogs world")).toBe("cat in a dogs world");
  });

  it("keeps an apostrophe only inside a word", () => {
    expect(spokenForm("McDonald's xStock")).toBe("mcdonald's xstock");
    expect(spokenForm("cat in a dog’s world")).toBe("cat in a dog's world");
    expect(spokenForm("'quoted' name")).toBe("quoted name");
  });

  it("folds accents, and drops emoji and scripts that have no Latin form", () => {
    expect(spokenForm("Société Générale")).toBe("societe generale");
    expect(spokenForm("EURØP")).toBe("europ");
    expect(spokenForm("Bonk 🐶🔥")).toBe("bonk");
    expect(spokenForm("หมูชาซู")).toBeNull();
    expect(spokenForm("危机就是转机")).toBeNull();
    expect(spokenForm("🚀🚀🚀")).toBeNull();
    expect(spokenForm("   ")).toBeNull();
  });

  it("drops links and refuses anything too long to be a name", () => {
    expect(spokenForm("Bonk https://example.com/x")).toBe("bonk");
    expect(spokenForm(Array.from({ length: 13 }, () => "word").join(" "))).toBeNull();
    expect(spokenForm("a".repeat(101))).toBeNull();
  });

  it("splits at capitals only when asked", () => {
    expect(spokenForm("deBridge")).toBe("debridge");
    expect(spokenForm("deBridge", { splitCamel: true })).toBe("de bridge");
    expect(spokenForm("PayPal USD", { splitCamel: true })).toBe("pay pal usd");
    expect(spokenForm("DoubleZero", { splitCamel: true })).toBe("double zero");
    expect(spokenForm("OpenAI", { splitCamel: true })).toBe("open a. i.");
    expect(spokenForm("GIGACHAD", { splitCamel: true })).toBe("gigachad");
  });

  it("always produces what Alexa accepts", () => {
    for (const name of ["ai16z", "Pump.fun", "S&P 500", "McDonald's xStock", "U.S.A. Coin", "x", "A", "100", "$$$", "a-b_c.d", "ÀÉÎõü"]) {
      const form = spokenForm(name);
      if (form !== null) expect(form, name).toMatch(SLOT_FORM_RE);
    }
  });
});

describe("tickerForms", () => {
  it("a ticker that reads as a word is said as one, with no spelling", () => {
    for (const ticker of ["WIF", "BONK", "JUP", "RAY", "PENGU", "TRUMP", "GRASS", "CARDS", "STONK"]) {
      expect(tickerForms(ticker), ticker).toEqual({ word: ticker.toLowerCase(), spelled: null });
    }
    expect(isPronounceable("wif")).toBe(true);
  });

  it("one or two letters are only ever spelled", () => {
    expect(tickerForms("W")).toEqual({ word: null, spelled: "w." });
    expect(tickerForms("ME")).toEqual({ word: null, spelled: "m. e." });
    expect(tickerForms("IO")).toEqual({ word: null, spelled: "i. o." });
  });

  it("no vowel: it can only be spelled", () => {
    expect(tickerForms("JLP")).toEqual({ word: null, spelled: "j. l. p." });
    expect(tickerForms("HNT")).toEqual({ word: null, spelled: "h. n. t." });
    expect(tickerForms("WBTC")).toEqual({ word: null, spelled: "w. b. t. c." });
    expect(tickerForms("CBBTC")).toEqual({ word: null, spelled: "c. b. b. t. c." });
  });

  it("short and unsayable: the word, and its spelling", () => {
    expect(tickerForms("JTO")).toEqual({ word: "jto", spelled: "j. t. o." });
    expect(tickerForms("USDC")).toEqual({ word: "usdc", spelled: "u. s. d. c." });
    expect(tickerForms("WLFI")).toEqual({ word: "wlfi", spelled: "w. l. f. i." });
    expect(tickerForms("KMNO")).toEqual({ word: "kmno", spelled: "k. m. n. o." });
  });

  it("a letter in front of a word is said as the letter, then the word", () => {
    expect(tickerForms("MSOL")).toEqual({ word: "msol", spelled: "m. sol" });
    expect(tickerForms("PNUT")).toEqual({ word: "pnut", spelled: "p. nut" });
    expect(tickerForms("ZCAT")).toEqual({ word: "zcat", spelled: "z. cat" });
  });

  it("long tickers are left as words, however odd", () => {
    expect(tickerForms("JITOSOL")).toEqual({ word: "jitosol", spelled: null });
    expect(tickerForms("NVDAX")).toEqual({ word: "nvdax", spelled: null });
    expect(tickerForms("BNSOL")).toEqual({ word: "bnsol", spelled: null });
  });

  it("digits and symbols in a ticker are written out", () => {
    expect(tickerForms("ai16z")).toEqual({ word: "ai sixteen z.", spelled: null });
    expect(tickerForms("2Z")).toEqual({ word: "two z.", spelled: null });
    expect(tickerForms("$INF8")).toEqual({ word: "inf eight", spelled: null });
    expect(tickerForms("usd.infra")).toEqual({ word: "usd dot infra", spelled: null });
  });

  it("nothing usable gives nothing", () => {
    for (const ticker of [null, undefined, "", "  ", "$", "机遇"]) expect(tickerForms(ticker)).toEqual({ word: null, spelled: null });
  });
});

describe("hintForms", () => {
  it("name first, then the ticker, then '<name> coin' and '<name> token'", () => {
    expect(hintForms({ name: "Bonk", symbol: "bonk" })).toEqual(["bonk", "bonk coin", "bonk token"]);
    expect(hintForms({ name: "Jupiter", symbol: "jup" })).toEqual(["jupiter", "jup", "jupiter coin", "jupiter token", "jup coin", "jup token"]);
    expect(hintForms({ name: "Pudgy Penguins", symbol: "pengu" })).toEqual([
      "pudgy penguins",
      "pengu",
      "pudgy penguins coin",
      "pudgy penguins token",
      "pengu coin",
      "pengu token",
    ]);
  });

  it("adds the spelling of a ticker nobody can pronounce", () => {
    expect(hintForms({ name: "Jito", symbol: "jto" })).toEqual(["jito", "jto", "j. t. o.", "jito coin", "jito token", "jto coin", "jto token"]);
    expect(hintForms({ name: "Wormhole", symbol: "w" })).toEqual(["wormhole", "w.", "wormhole coin", "wormhole token"]);
    expect(hintForms({ name: "USDC", symbol: "usdc" })).toEqual(["usdc", "u. s. d. c.", "usdc coin", "usdc token"]);
  });

  it("puts pronunciation aliases right after the name and ticker", () => {
    const forms = hintForms({ name: "dogwifhat", symbol: "wif", aliases: ["dog wif hat", "Dog With Hat ", "not ok: 42"] });
    expect(forms).toEqual(["dogwifhat", "wif", "dog wif hat", "dog with hat", "dogwifhat coin", "dogwifhat token", "wif coin", "wif token"]);
  });

  it("splits names at capitals and before 'coin'", () => {
    expect(hintForms({ name: "deBridge", symbol: "dbr" })).toEqual(["debridge", "d. b. r.", "de bridge", "debridge coin", "debridge token"]);
    expect(hintForms({ name: "Fartcoin", symbol: "fartcoin" })).toEqual(["fartcoin", "fart coin", "fartcoin token"]);
    expect(hintForms({ name: "DoubleZero", symbol: "2z" })).toEqual(["doublezero", "two z.", "double zero", "doublezero coin", "doublezero token"]);
  });

  it("says a name without its bracketed part, and keeps the full name as a synonym", () => {
    expect(hintForms({ name: "Frax (prev. FXS)", symbol: "frax" }).slice(0, 2)).toEqual(["frax", "frax prev f. x. s."]);
    expect(hintForms({ name: "Wrapped Ethereum (Sollet)", symbol: "soeth" })).toEqual([
      "wrapped ethereum",
      "soeth",
      "wrapped ethereum sollet",
      "wrapped ethereum coin",
      "wrapped ethereum token",
      "soeth coin",
      "soeth token",
    ]);
  });

  it("does not say 'coin coin' or hang 'coin' on a long name", () => {
    expect(hintForms({ name: "Useless Coin", symbol: "useless" })).toEqual(["useless coin", "useless", "useless token"]);
    expect(hintForms({ name: "Jupiter Perpetuals Liquidity Provider Token", symbol: "jlp" })).toEqual(["jupiter perpetuals liquidity provider token", "j. l. p."]);
    const fund = hintForms({ name: "BlackRock USD Institutional Digital Liquidity Fund", symbol: "buidl" });
    expect(fund).not.toContain("blackrock usd institutional digital liquidity fund coin");
    expect(fund).toContain("buidl token");
  });

  it("falls back to the ticker when the name cannot be said, and gives nothing when neither can", () => {
    expect(hintForms({ name: "หมูชาซู", symbol: "Suzy" })).toEqual(["suzy", "suzy coin", "suzy token"]);
    expect(hintForms({ name: "危机就是转机", symbol: "机遇" })).toEqual([]);
    expect(hintForms({ name: null, symbol: null })).toEqual([]);
  });

  it("every form is something Alexa accepts", () => {
    const names: Array<[string, string]> = [
      ["ai16z", "AI16Z"],
      ["Pump.fun", "PUMP"],
      ["iShares Core S&P 500 ETF (Ondo Tokenized ETF)", "IVVON"],
      ["McDonald's xStock", "MCDx"],
      ["EUR CoinVertible", "EURCV"],
      ["WrappedM by M0", "wM"],
    ];
    for (const [name, symbol] of names) {
      const forms = hintForms({ name, symbol });
      expect(forms.length, name).toBeGreaterThan(0);
      for (const form of forms) {
        expect(form, name).toMatch(SLOT_FORM_RE);
        expect(form.length, name).toBeLessThanOrEqual(140);
      }
      expect(new Set(forms).size, name).toBe(forms.length);
    }
  });
});

describe("buildSlotValues", () => {
  const WIF: HintSource = { id: "dogwifcoin", symbol: "wif", name: "dogwifhat", rank: 2, aliases: ["dog wif hat"] };
  const BONK: HintSource = { id: "bonk", symbol: "bonk", name: "Bonk", rank: 1 };
  const UNLISTED: HintSource = { id: "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump", symbol: "QEPE", name: "Quantum Pepe", rank: 9 };

  it("gives each token an id from the API, a value and synonyms", () => {
    expect(buildSlotValues([WIF, BONK, UNLISTED])).toEqual([
      { id: UNLISTED.id, name: { value: "quantum pepe", synonyms: ["qepe", "quantum pepe coin", "quantum pepe token", "qepe coin", "qepe token"] } },
      { id: "bonk", name: { value: "bonk", synonyms: ["bonk coin", "bonk token"] } },
      { id: "dogwifcoin", name: { value: "dogwifhat", synonyms: ["wif", "dog wif hat", "dogwifhat coin", "dogwifhat token", "wif coin", "wif token"] } },
    ]);
  });

  it("is sorted by id and does not depend on the order of its input", () => {
    const sources: HintSource[] = [
      WIF,
      BONK,
      UNLISTED,
      { id: "jupiter-exchange-solana", symbol: "jup", name: "Jupiter", rank: 0 },
      { id: "jupiter-staked-sol", symbol: "jupsol", name: "Jupiter Staked SOL", rank: 5 },
      { id: "zebec-network", symbol: "zbcn", name: "Zebec Network", rank: 7 },
      { id: "Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump", symbol: "CATE", name: "Catecoin", rank: 8 },
    ];
    const expected = JSON.stringify(buildSlotValues(sources));
    const ids = (JSON.parse(expected) as Array<{ id: string }>).map((v) => v.id);
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    // Capitals sort before lower case in code-unit order, on every machine.
    expect(ids[0]).toBe("9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump");
    expect(ids[1]).toBe("Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump");
    for (const shuffled of [[...sources].reverse(), [...sources.slice(3), ...sources.slice(0, 3)], [...sources].sort((a, b) => b.rank - a.rank)]) {
      expect(JSON.stringify(buildSlotValues(shuffled))).toBe(expected);
    }
    expect(JSON.stringify(buildSlotValues(sources))).toBe(expected);
  });

  it("never lists one spoken form under two values: the better-known token keeps it", () => {
    const values = buildSlotValues([
      { id: "quantum-inu-2", symbol: "QI", name: "Quantum Inu", rank: 3 },
      { id: "9xtn8md2dUVnbweTHaVGAD2TyNUayHDKHugv6H9npump", symbol: "QI", name: "Quantum Intelligence", rank: 4 },
      { id: "nvidia-ondo-tokenized-stock", symbol: "nvdaon", name: "NVIDIA (Ondo Tokenized Stock)", rank: 1 },
      { id: "nvidia-copy", symbol: "nvdaon", name: "Nvidia", rank: 2 },
    ]);
    const forms = values.flatMap((v) => [v.name.value, ...v.name.synonyms]);
    expect(new Set(forms).size).toBe(forms.length);
    const of = (id: string) => values.find((v) => v.id === id)?.name;
    expect(of("quantum-inu-2")?.synonyms).toContain("q. i.");
    expect(of("9xtn8md2dUVnbweTHaVGAD2TyNUayHDKHugv6H9npump")).toEqual({ value: "quantum intelligence", synonyms: ["quantum intelligence coin", "quantum intelligence token"] });
    expect(of("nvidia-ondo-tokenized-stock")?.value).toBe("nvidia");
    // Everything the copy could be called is taken, so it is not a value at all.
    expect(of("nvidia-copy")).toBeUndefined();
  });

  it("a same-ranked tie is broken by id, so the outcome is still fixed", () => {
    const a: HintSource = { id: "aaa", symbol: "same", name: "Same", rank: 1 };
    const b: HintSource = { id: "bbb", symbol: "same", name: "Same", rank: 1 };
    expect(buildSlotValues([b, a])).toEqual(buildSlotValues([a, b]));
    expect(buildSlotValues([b, a]).map((v) => v.id)).toEqual(["aaa"]);
  });

  it("never uses a bare command word as a value: the token stays reachable as '<word> coin'", () => {
    const values = buildSlotValues([
      { id: "chainlink", symbol: "link", name: "Chainlink", rank: 1 },
      { id: "send-coin", symbol: "send", name: "Send", rank: 2 },
      { id: "magic-eden", symbol: "me", name: "Magic Eden", rank: 3 },
      { id: "home", symbol: "home", name: "HOME", rank: 4 },
      { id: "why-token", symbol: "why", name: "Why", rank: 5 },
      { id: "i-coin", symbol: "i", name: "I", rank: 6 },
    ]);
    const forms = values.flatMap((v) => [v.name.value, ...v.name.synonyms]);
    for (const word of ["link", "send", "me", "home", "why", "i", "i."]) expect(forms, word).not.toContain(word);
    const of = (id: string) => values.find((v) => v.id === id)?.name;
    expect(of("chainlink")).toEqual({ value: "chainlink", synonyms: ["chainlink coin", "chainlink token", "link coin", "link token"] });
    expect(of("send-coin")).toEqual({ value: "send coin", synonyms: ["send token"] });
    expect(of("magic-eden")?.synonyms).toContain("m. e.");
    expect(of("home")?.value).toBe("home coin");
    for (const word of ["send", "buy", "sell", "link", "me", "repeat", "check", "report", "code", "telegram", "stop", "help", "yes", "no", "what", "is", "tell"]) {
      expect(COMMAND_WORDS.has(word), word).toBe(true);
    }
  });

  it("takes extra reserved words, such as those of the model's sample utterances", () => {
    const sources: HintSource[] = [{ id: "trust-coin", symbol: "trust", name: "Trust", rank: 1 }];
    expect(buildSlotValues(sources)[0]?.name.value).toBe("trust");
    expect(buildSlotValues(sources, { reserved: new Set(["trust"]) })[0]?.name).toEqual({ value: "trust coin", synonyms: ["trust token"] });
  });

  it("leaves out names that should not be in a voice model, and tokens with nothing sayable", () => {
    const values = buildSlotValues([
      BONK,
      { id: "7SL2VnfYQeKrEPVq3CwTkxGAHYDbAbTbTccuHbUVpump", symbol: "NIO", name: "Nigga Its Over", rank: 0 },
      { id: "CSos2dBrTestMint11111111111111111111111111", symbol: "机遇", name: "危机就是转机", rank: 0 },
      { id: "has space", symbol: "x", name: "Fine Name", rank: 0 },
      { id: "", symbol: "y", name: "Other Name", rank: 0 },
    ]);
    expect(values.map((v) => v.id)).toEqual(["bonk"]);
    expect(isBlockedName("Bonk")).toBe(false);
    expect(isBlockedName("Grape Protocol")).toBe(false);
  });

  it("keeps the first of two sources with the same id", () => {
    const values = buildSlotValues([BONK, { id: "bonk", symbol: "other", name: "Other", rank: 5 }]);
    expect(values).toHaveLength(1);
    expect(values[0]?.name.value).toBe("bonk");
  });

  it("caps synonyms per value", () => {
    const values = buildSlotValues([WIF], { maxSynonyms: 2 });
    expect(values[0]?.name).toEqual({ value: "dogwifhat", synonyms: ["wif", "dog wif hat"] });
    expect(buildSlotValues([WIF], { maxSynonyms: 0 })[0]?.name).toEqual({ value: "dogwifhat", synonyms: [] });
  });

  describe("with a budget for values plus synonyms (Alexa's dynamic-entity limit)", () => {
    const many: HintSource[] = Array.from({ length: 30 }, (_, i) => ({
      id: `coin-${String(i).padStart(2, "0")}`,
      symbol: `tk${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}o`,
      name: `Token ${numberWords(String(i + 1))}`,
      rank: i,
    }));

    it("never goes over it, and gives every token its value before any synonym", () => {
      const values = buildSlotValues(many, { budget: 100, maxSynonyms: 4 });
      expect(countForms(values)).toBe(100);
      expect(values).toHaveLength(30);
      // 30 values, then 70 synonyms dealt one at a time from the best known: 3 each for the first 10, 2 for the rest.
      const synonymsOf = (id: string) => values.find((v) => v.id === id)?.name.synonyms.length;
      expect(synonymsOf("coin-00")).toBe(3);
      expect(synonymsOf("coin-09")).toBe(3);
      expect(synonymsOf("coin-10")).toBe(2);
      expect(synonymsOf("coin-29")).toBe(2);
    });

    it("drops the least known tokens when even the values do not fit", () => {
      const values = buildSlotValues(many, { budget: 12 });
      expect(values.map((v) => v.id)).toEqual(many.slice(0, 12).map((s) => s.id));
      expect(countForms(values)).toBe(12);
      expect(values.every((v) => v.name.synonyms.length === 0)).toBe(true);
      expect(buildSlotValues(many, { budget: 0 })).toEqual([]);
    });

    it("does not pad when there is room to spare", () => {
      const values = buildSlotValues([BONK, WIF], { budget: 100 });
      expect(countForms(values)).toBe(3 + 7);
    });
  });
});
