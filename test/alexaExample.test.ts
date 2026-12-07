import { describe, expect, it } from "vitest";
import { EXAMPLE_TTL_MS, ExampleToken, pickExample } from "../src/alexa/example.js";

describe("pickExample", () => {
  it("takes the first coin whose name is one plain, sayable word, as CoinGecko writes it", () => {
    // The order CoinGecko gave for its Solana meme category on 7 Dec 2026.
    const coins = [{ name: "Official Trump" }, { name: "Pudgy Penguins" }, { name: "Bonk" }, { name: "dogwifhat" }, { name: "Fartcoin" }];
    expect(pickExample(coins)).toBe("Bonk");
    expect(pickExample(coins.slice(3))).toBe("dogwifhat");
  });

  it("passes over names with digits or symbols, names too short or too long, letters that do not read as a word, and the skill's own commands", () => {
    expect(pickExample([{ name: "ai16z" }, { name: "Dog (Bitcoin)" }, { name: "WLFI" }, { name: "io" }, { name: "Supercalifragilistic" }, { name: "Send" }, { name: "Token" }, { name: "Jupiter" }])).toBe("Jupiter");
  });

  it("gives nothing when no name will do, or the list is empty", () => {
    expect(pickExample([])).toBeNull();
    expect(pickExample([{ name: null }, {}, { name: "  " }, { name: "USD Coin" }])).toBeNull();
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
    expect(example.name()).toBeNull();
    expect(calls).toBe(1);
    await example.refresh();
    expect(example.name()).toBe("Bonk");
    expect(calls).toBe(1);
  });

  it("serves the old example while a stale one is fetched again, and follows the market when it changes", async () => {
    let now = 0;
    let top = "Bonk";
    const example = new ExampleToken({ fetchCoins: async () => [{ name: top }], now: () => now });
    await example.refresh();

    top = "Jupiter";
    now = EXAMPLE_TTL_MS + 1;
    expect(example.name()).toBe("Bonk");
    await example.refresh();
    expect(example.name()).toBe("Jupiter");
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
    expect(example.name()).toBe("Bonk");
    await expect(example.refresh()).resolves.toBe(false);
    const after = calls;
    expect(example.name()).toBe("Bonk");
    expect(example.name()).toBe("Bonk");
    expect(calls).toBe(after);
  });
});
