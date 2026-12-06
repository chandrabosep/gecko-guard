import { describe, expect, it } from "vitest";
import { formatAmountNumber, formatBps, formatPct, formatTokenAmount, fromRaw, moneyToRaw, portionOf, rawToNumber, toRaw } from "../src/trade/amounts.js";

describe("raw amounts", () => {
  it("turns a decimal amount into whole smallest units, exactly", () => {
    expect(toRaw(1, 9)).toBe(1_000_000_000n);
    expect(toRaw(0.3, 9)).toBe(300_000_000n); // not 299999999: 0.3 is read as the decimal it was typed as
    expect(toRaw(0.1 + 0.2, 9)).toBe(300_000_000n);
    expect(toRaw("1.5", 6)).toBe(1_500_000n);
    expect(toRaw(1000, 5)).toBe(100_000_000n);
    expect(toRaw(0.0000001, 9)).toBe(100n);
    expect(toRaw("123456789012.123456789", 9)).toBe(123456789012123456789n);
    expect(toRaw(5, 0)).toBe(5n);
  });

  it("rounds down, never up: nobody is asked for more than they said", () => {
    expect(toRaw("0.1234567899", 9)).toBe(123_456_789n);
    expect(toRaw(1.999999, 2)).toBe(199n);
    expect(toRaw(0.0000004, 6)).toBe(0n);
  });

  it("refuses anything that is not a plain non-negative number", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "abc", "1e5", "1,000", "", "-2", "1.2.3"]) expect(toRaw(bad, 6)).toBeNull();
    expect(() => toRaw(1, 30)).toThrow(RangeError);
  });

  it("reads raw units back as an exact decimal", () => {
    expect(fromRaw(1_500_000n, 6)).toBe("1.5");
    expect(fromRaw(1n, 9)).toBe("0.000000001");
    expect(fromRaw(834694675459207006n, 5)).toBe("8346946754592.07006");
    expect(fromRaw(42n, 0)).toBe("42");
    expect(fromRaw(0n, 9)).toBe("0");
    expect(rawToNumber(96_338_371n, 9)).toBeCloseTo(0.096338371, 12);
  });
});

describe("portions of a balance", () => {
  it("half, a quarter and all of a balance, in whole units", () => {
    expect(portionOf(1_000_000n, 50)).toBe(500_000n);
    expect(portionOf(1_000_000n, 25)).toBe(250_000n);
    expect(portionOf(1_000_000n, 12.5)).toBe(125_000n);
    // An odd balance: half is rounded down, and "all" is every last unit.
    expect(portionOf(5n, 50)).toBe(2n);
    expect(portionOf(5n, 100)).toBe(5n);
    expect(portionOf(5n, 250)).toBe(5n);
  });

  it("keeps exact for balances far beyond what a float can hold", () => {
    const balance = 834694675459207006n; // a real BONK balance, 5 decimals
    expect(portionOf(balance, 50)).toBe(417347337729603503n);
    expect(portionOf(balance, 100)).toBe(balance);
    expect(portionOf(balance, 1)).toBe(8346946754592070n);
  });

  it("nothing for zero, negative or nonsense percentages", () => {
    for (const p of [0, -5, Number.NaN]) expect(portionOf(1_000n, p)).toBe(0n);
  });
});

describe("money into an asset", () => {
  it("500 dollars at 5,190.04 dollars per SOL is 0.096338371 SOL", () => {
    expect(moneyToRaw(500, 5190.04, 9)).toBe(96_338_371n);
  });

  it("10 dollars at 0.999566 dollars per USDC is 10.004341 USDC", () => {
    expect(moneyToRaw(10, 0.999566, 6)).toBe(10_004_341n);
  });

  it("no price, no amount", () => {
    for (const [money, price] of [[500, 0], [500, -1], [0, 10], [Number.NaN, 10], [500, Number.NaN]] as const) expect(moneyToRaw(money, price, 9)).toBeNull();
  });
});

describe("amounts for people", () => {
  it("groups big amounts and keeps small ones readable, without rounding up", () => {
    expect(formatTokenAmount(32_897_666_133n, 5)).toBe("328,976");
    expect(formatTokenAmount(96_338_371n, 9)).toBe("0.09633");
    expect(formatTokenAmount(1_500_000_000n, 9)).toBe("1.5");
    expect(formatTokenAmount(12_345_678n, 6)).toBe("12.34");
    expect(formatTokenAmount(38_050n, 9)).toBe("0.00003805");
    expect(formatTokenAmount(999_999n, 6)).toBe("0.9999");
    expect(formatTokenAmount(0n, 6)).toBe("0");
  });

  it("formats plain numbers, percentages and basis points", () => {
    expect(formatAmountNumber(9300003.43)).toBe("9.3M");
    expect(formatAmountNumber(8_346_946_754_592.07)).toBe("8.35T");
    expect(formatAmountNumber(13_000_000_000)).toBe("13B");
    expect(formatAmountNumber(1234.5)).toBe("1,235");
    expect(formatAmountNumber(0.00012341)).toBe("0.0001234");
    expect(formatBps(50)).toBe("0.5%");
    expect(formatBps(300)).toBe("3%");
    expect(formatPct(0.5931)).toBe("0.59%");
    expect(formatPct(0.004)).toBe("less than 0.01%");
    expect(formatPct(0)).toBe("0%");
  });
});
