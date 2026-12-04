import { describe, expect, it } from "vitest";
import { formatAge, formatChangePct, formatCount, formatSharePct, formatUsd, shortAddress } from "../src/format.js";

describe("formatUsd", () => {
  it.each([
    [1312711.35, "$1.31M"],
    [130296.96, "$130.3K"],
    [84.82363399911712, "$84.82"],
    [3903467.7662, "$3.9M"],
    [174302386, "$174.3M"],
    [2_500_000_000, "$2.5B"],
    [0.000001980838061, "$0.00000198"],
    [0.000435204599, "$0.000435"],
    [1.0014, "$1.00"],
    [0, "$0"],
  ])("%s -> %s", (value, expected) => {
    expect(formatUsd(value)).toBe(expected);
  });

  it("never invents a value for missing data", () => {
    expect(formatUsd(null)).toBe("unknown");
    expect(formatUsd(Number.NaN)).toBe("unknown");
  });
});

describe("percent formatting", () => {
  it("formats signed changes", () => {
    expect(formatChangePct(-5.47468)).toBe("-5.5%");
    expect(formatChangePct(12.34)).toBe("+12.3%");
    expect(formatChangePct(0.01)).toBe("0%");
    expect(formatChangePct(250.4)).toBe("+250%");
    expect(formatChangePct(null)).toBe("unknown");
  });

  it("never rounds a near-total share up to 100%", () => {
    expect(formatSharePct(99.9997)).toBe("99.99%");
    expect(formatSharePct(40.6784)).toBe("40.7%");
    expect(formatSharePct(100)).toBe("100%");
    expect(formatSharePct(null)).toBe("unknown");
  });
});

describe("counts, ages, addresses", () => {
  it("formats counts with separators", () => {
    expect(formatCount(1015157)).toBe("1,015,157");
    expect(formatCount(null)).toBe("unknown");
  });

  it("formats ages in plain words", () => {
    const now = new Date("2026-12-04T16:00:00Z");
    expect(formatAge("2026-12-04T15:40:00Z", now)).toBe("less than an hour");
    expect(formatAge("2026-12-04T10:00:00Z", now)).toBe("6 hours");
    expect(formatAge("2026-11-27T16:00:00Z", now)).toBe("7 days");
    expect(formatAge("2026-05-01T01:08:20Z", now)).toBe("7 months");
    expect(formatAge("2023-01-05T08:16:55Z", now)).toBe("3 years");
  });

  it("shortens addresses", () => {
    expect(shortAddress("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")).toBe("DezX…B263");
  });
});
