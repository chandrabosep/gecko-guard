import { describe, expect, it } from "vitest";
import { EXAMPLE_TTL_MS, ExampleToken, pickExamples } from "../src/alexa/example.js";

describe("pickExamples", () => {
  it("keeps the coins whose name is one plain, sayable word, in CoinGecko's order and as CoinGecko writes them", () => {
    // The order CoinGecko gave for its Solana meme category on 7 Dec 2026.
    const coins = [{ name: "Official Trump" }, { name: "Pudgy Penguins" }, { name: "Bonk" }, { name: "dogwifhat" }, { name: "Useless Coin" }, { name: "Comedian" }];
    expect(pickExamples(coins)).toEqual(["Bonk", "dogwifhat", "Comedian"]);
    expect(pickExamples(coins, 1)).toEqual(["Bonk"]);
  });

  it("passes over names with digits or symbols, names too short or too long, letters that do not read as a word, the skill's own commands, and repeats", () => {
    const coins = [{ name: "ai16z" }, { name: "Dog (Bitcoin)" }, { name: "WLFI" }, { name: "io" }, { name: "Supercalifragilistic" }, { name: "Send" }, { name: "Token" }, { name: "Jupiter" }, { name: "JUPITER" }];
    expect(pickExamples(coins)).toEqual(["Jupiter"]);
  });

  it("gives nothing when no name will do, or the list is empty", () => {
    expect(pickExamples([])).toEqual([]);
    expect(pickExamples([{ name: null }, {}, { name: "  " }, { name: "USD Coin" }])).toEqual([]);
  });
});

describe("ExampleToken", () => {
  it("has no example before the first fetch, never waits for one, and has it once the fetch lands", async () => {
    let calls = 0;
    const example = new ExampleToken({
      fetchCoins: async () => {
        calls++;
        return [{ name: "Bonk" }];
      },
    });
    expect(example.names()).toEqual([]);
    expect(calls).toBe(1);
    await example.refresh();
    expect(example.names()).toEqual(["Bonk"]);
    expect(calls).toBe(1);
  });

  it("serves the old example while a stale one is fetched again, and follows the market when it changes", async () => {
    let now = 0;
    let top = "Bonk";
    const example = new ExampleToken({ fetchCoins: async () => [{ name: top }], now: () => now });
    await example.refresh();

    top = "Jupiter";
    now = EXAMPLE_TTL_MS + 1;
    expect(example.names()).toEqual(["Bonk"]);
    await example.refresh();
    expect(example.names()).toEqual(["Jupiter"]);
  });

  it("keeps the last example when CoinGecko cannot be reached, and does not retry on every request", async () => {
    let now = 0;
    let fail = false;
    let calls = 0;
    const example = new ExampleToken({
      fetchCoins: async () => {
        calls++;
        if (fail) throw new Error("503");
        return [{ name: "Bonk" }];
      },
      now: () => now,
    });
    await example.refresh();

    fail = true;
    now = EXAMPLE_TTL_MS + 1;
    expect(example.names()).toEqual(["Bonk"]);
    await expect(example.refresh()).resolves.toBe(false);
    const after = calls;
    expect(example.names()).toEqual(["Bonk"]);
    expect(example.names()).toEqual(["Bonk"]);
    expect(calls).toBe(after);
  });
});
