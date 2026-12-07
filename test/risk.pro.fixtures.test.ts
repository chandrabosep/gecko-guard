import { beforeAll, describe, expect, it } from "vitest";
import { voiceVerdict } from "../src/alexa/voice.js";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { fetchTokenFacts } from "../src/coingecko/tokenFacts.js";
import { assessRisk } from "../src/risk/engine.js";
import type { ReasonId, RiskReport } from "../src/risk/types.js";
import type { TokenFacts } from "../src/types.js";
import { createReplay, createReplayStack, MINTS, PRO_MINTS, PRO_RECORDED_AT } from "./helpers/replay.js";

/**
 * Risk engine against responses recorded on the Pro plan (test/fixtures/http-pro),
 * which include the Analyst-only top_holders and supply_breakdown calls.
 * Flow under test: recorded HTTP -> CoinGeckoClient -> normalizer -> risk engine -> spoken line.
 * The exact numbers are what the API returned at recording time; they need
 * updating if this set is re-recorded (pnpm fixtures:record:pro).
 */

type Name = keyof typeof PRO_MINTS;

const stack = createReplayStack("http-pro");
const facts = {} as Record<Name, TokenFacts>;
const reports = {} as Record<Name, RiskReport>;

beforeAll(async () => {
  for (const key of Object.keys(PRO_MINTS) as Name[]) {
    facts[key] = await fetchTokenFacts(stack.client, PRO_MINTS[key], stack.now);
    reports[key] = assessRisk(facts[key]);
  }
});

function find(report: RiskReport, id: ReasonId) {
  return report.reasons.find((r) => r.id === id);
}

function reasonOf(report: RiskReport, id: ReasonId) {
  const found = find(report, id);
  if (!found) throw new Error(`no reason with id ${id}`);
  return found;
}

function flagged(report: RiskReport): string[] {
  return report.reasons.filter((r) => r.points > 0).map((r) => `${r.id}:${r.level}:${r.points}`);
}

function spoken(name: Name): string {
  return voiceVerdict({ assessed: { facts: facts[name], report: reports[name] }, query: null, sameNameCount: 1 });
}

const SPEAKABLE_RE = /^[A-Za-z0-9 .,:;!?'()-]*$/;

describe("recorded Pro data loads completely", () => {
  it("every request had a recorded response and no call failed", () => {
    expect(stack.replay.misses).toEqual([]);
    for (const f of Object.values(facts)) {
      expect(f.dataGaps).toEqual([]);
      expect(f.fetchedAt).toBe(PRO_RECORDED_AT.toISOString());
    }
  });

  it("asks for the supply breakdown only for Coingecko-listed tokens", () => {
    expect(stack.replay.calls.filter((c) => c.includes("/supply_breakdown")).sort()).toEqual([
      "/coins/jupiter-exchange-solana/supply_breakdown",
      "/coins/official-trump/supply_breakdown",
      "/coins/orca/supply_breakdown",
    ]);
  });

  it("uses the holder list on every token, so pool wallets are never counted as whales", () => {
    for (const f of Object.values(facts)) expect(f.top10Source).toBe("top_holders_ex_lp");
  });
});

describe("JUP: big wallets the API cannot identify", () => {
  it("has no holder labels and no supply breakdown to go on", () => {
    const f = facts.jup;
    expect(f).toMatchObject({ coingeckoCoinId: "jupiter-exchange-solana", marketCapRank: 77, holderCount: 825204, top10HolderPct: 64.6504, nonCirculatingHolders: null });
    expect(f.oldestPoolCreatedAt).toBe("2024-02-08T02:04:35Z");
    expect(f.liquidityUsd).toBeGreaterThan(3_000_000);
    // Coingecko's own supply figures: about 3.32 billion of 6.86 billion in circulation.
    expect(f.circulatingSupply).toBe(3319369204.37);
    expect(f.totalSupply).toBe(6861485487.146523);
  });

  it("gets the softened, honest wording instead of 'a few wallets hold most of it'", () => {
    const r = reasonOf(reports.jup, "top10");
    expect(r).toMatchObject({ level: "caution", points: 15, short: "big wallets hold a large share", field: "top_holders: percentage (LP accounts removed)" });
    expect(r.text).toBe(
      "The 10 biggest wallets hold 64.7% of all tokens (trading-pool wallets are not counted). " +
        "On big, long-running projects these are often team, treasury or exchange wallets, but the data doesn't tell us whose they are. " +
        "Coingecko counts 51.6% of all tokens as not in circulation. " +
        "If large holders sell, the price can still fall.",
    );
  });

  it("is GREEN with that caution as its only flag (it was yellow on 30 points before the change)", () => {
    expect(flagged(reports.jup)).toEqual(["top10:caution:15"]);
    expect(reports.jup.verdict).toBe("green");
    expect(find(reports.jup, "non_circulating")).toBeUndefined();
  });

  it("is not flagged for busy trading: about 2.2 times the money in its pools", () => {
    const f = facts.jup;
    expect((f.volume24hUsd ?? 0) / (f.liquidityUsd ?? 1)).toBeCloseTo(2.24, 1);
    expect(f.trades24h?.uniqueTraders24h).toBe(13077);
    expect(find(reports.jup, "wash_trading")).toBeUndefined();
    expect(find(reports.jup, "fake_volume")).toBeUndefined();
  });

  it("is spoken as low risk with the note", () => {
    expect(spoken("jup")).toBe(
      "Jupiter looks low risk. No major warning signs, but note: big wallets hold a large share. About 3.1 million dollars is available to trade, and about 830 thousand wallets hold it.",
    );
  });
});

describe("ORCA: its biggest wallet is named by Coingecko's supply breakdown", () => {
  it("leaves the treasury wallet out of the count and says which wallet and why", () => {
    expect(facts.orca.nonCirculatingHolders).toEqual({ count: 1, pct: 18.9345, labels: ["Orca Community Treasury Wallet"] });
    // 62.3% with that wallet counted (over the 60% danger line), 45.5% without it.
    expect(facts.orca.top10HolderPct).toBe(45.5124);
    expect(reasonOf(reports.orca, "non_circulating")).toMatchObject({ level: "info", points: 0 });
    expect(reasonOf(reports.orca, "non_circulating").text).toBe(
      'Coingecko lists one of the biggest wallets, holding 18.9% of all tokens, as not in circulation, labelled "Orca Community Treasury Wallet". ' +
        "We left it out of the biggest-wallets count. If those tokens are released later, they could be sold.",
    );
  });

  it("still judges the wallets that are left: 45.5% is a caution", () => {
    const r = reasonOf(reports.orca, "top10");
    expect(r).toMatchObject({ level: "caution", points: 15 });
    expect(r.text).toContain("45.5% of all tokens (trading-pool wallets and one wallet Coingecko lists as not in circulation are not counted)");
    // No circulation figure here: the non-circulating wallet has already been taken out.
    expect(r.text).not.toContain("Coingecko counts");
  });

  it("is YELLOW: the concentration caution plus an active mint authority", () => {
    expect(flagged(reports.orca).sort()).toEqual(["mint_authority:caution:8", "top10:caution:15"]);
    expect(reports.orca.verdict).toBe("yellow");
  });
});

describe("TRUMP: one unlabelled wallet with 70% of the supply, listed as non-circulating", () => {
  it("counts the other wallets, and flags the size of what is held back", () => {
    expect(facts.trump.nonCirculatingHolders).toEqual({ count: 1, pct: 70.6133, labels: [] });
    expect(facts.trump.top10HolderPct).toBe(17.7567);
    expect(reasonOf(reports.trump, "top10").level).toBe("good");
    const r = reasonOf(reports.trump, "non_circulating");
    expect(r).toMatchObject({ level: "caution", points: 10, short: "a large share is not in circulation yet" });
    expect(r.text).toContain("holding 70.6% of all tokens, as not in circulation. We left it out");
    // The wallet has no label in Coingecko's data, so none is given.
    expect(r.text).not.toContain("labelled");
  });

  it("is GREEN with that caution spoken", () => {
    expect(flagged(reports.trump)).toEqual(["non_circulating:caution:10"]);
    expect(reports.trump.verdict).toBe("green");
    expect(spoken("trump")).toBe(
      "Official Trump looks low risk. No major warning signs, but note: a large share is not in circulation yet. About 4.3 million dollars is available to trade, and about 690 thousand wallets hold it.",
    );
  });
});

describe("fake PEPE (FapH…y8ir) seen through the Pro plan", () => {
  it("trips both fake-volume checks: 3 wallets, and 1,972 times the money in its pools", () => {
    const f = facts.pepeFake;
    expect(f.liquidityUsd).toBeCloseTo(84.82, 1);
    expect(f.volume24hUsd).toBeCloseTo(167_284.68, 1);
    expect(f.trades24h).toMatchObject({ buys24h: 14, sells24h: 14, uniqueTraders24h: 3, poolsCounted: 1 });

    expect(reasonOf(reports.pepeFake, "fake_volume").text).toBe(
      "It shows $167.3K of trading in 24 hours, but only 3 wallets did all of it (28 trades). A few wallets trading back and forth is a common way to fake activity.",
    );
    const wash = reasonOf(reports.pepeFake, "wash_trading");
    expect(wash).toMatchObject({ level: "danger", points: 20, value: 1972.15 });
    expect(wash.text).toContain("$167.3K traded in 24 hours against about $84.82 available, roughly 1,972 times over");
  });

  it("is RED", () => {
    expect(reports.pepeFake.verdict).toBe("red");
    expect(reports.pepeFake.score).toBe(100);
  });
});

describe("a trending day-old token (Jordglob)", () => {
  it("shows $4.16M of volume against $10.8K in its pools, from thousands of wallets", () => {
    const f = facts.jordglob;
    expect(f.coingeckoListed).toBe(false);
    expect(f.liquidityUsd).toBeCloseTo(10_775, 0);
    expect(f.volume24hUsd).toBeCloseTo(4_164_718, 0);
    expect(f.trades24h?.uniqueTraders24h).toBe(16868);
  });

  it("is flagged for the ratio, and not for the number of wallets", () => {
    const wash = reasonOf(reports.jordglob, "wash_trading");
    expect(wash).toMatchObject({ level: "danger", points: 20, short: "trading looks unnaturally busy" });
    expect(wash.text).toBe(
      "Trading looks unnaturally busy for how little money is in its pools: $4.16M traded in 24 hours against about $10.8K available, roughly 387 times over. This can be faked to make a token look popular.",
    );
    expect(find(reports.jordglob, "fake_volume")).toBeUndefined();
  });

  it("is RED, and the busy trading is among the first things said", () => {
    expect(reports.jordglob.verdict).toBe("red");
    expect(reports.jordglob.headline).toBe("Serious warning signs: brand new, and trading looks unnaturally busy.");
    expect(spoken("jordglob")).toContain("Main concerns: brand new, and trading looks unnaturally busy.");
  });
});

describe("a token whose volume comes from 8 wallets (BLUAI)", () => {
  it("has plenty of trades and pool money, so only the wallet count gives it away", () => {
    const f = facts.bluai;
    expect(f.trades24h).toMatchObject({ buys24h: 407, sells24h: 397, uniqueTraders24h: 8, poolsCounted: 1 });
    expect(f.liquidityUsd).toBeGreaterThan(100_000);
    expect(reasonOf(reports.bluai, "activity").level).toBe("good");
    expect(find(reports.bluai, "wash_trading")).toBeUndefined();
  });

  it("is flagged as staged volume, which moves it from yellow to RED", () => {
    const r = reasonOf(reports.bluai, "fake_volume");
    expect(r.text).toBe(
      "It shows $43.4K of trading in 24 hours, but only 8 wallets did all of it (804 trades). A few wallets trading back and forth is a common way to fake activity.",
    );
    expect(reports.bluai.score).toBe(54);
    expect(reports.bluai.verdict).toBe("red");
    // Without that reason the same facts score 34: yellow.
    expect(reports.bluai.score - r.points).toBe(34);
  });
});

describe("every spoken verdict in this set", () => {
  it("is plain speakable text within the word limit", () => {
    for (const name of Object.keys(PRO_MINTS) as Name[]) {
      const text = spoken(name);
      expect(text).toMatch(SPEAKABLE_RE);
      expect(text.split(/\s+/).length).toBeLessThanOrEqual(40);
    }
  });
});

describe("when the supply breakdown cannot be loaded", () => {
  it("says so, and counts every wallet instead of assuming any are locked", async () => {
    const replay = createReplay("http-pro");
    const failing: typeof fetch = async (input, init) => {
      const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.includes("/supply_breakdown")) return new Response(JSON.stringify({ error: "upstream" }), { status: 500 });
      return replay.fetchImpl(input, init);
    };
    const client = new CoinGeckoClient({ plan: "pro", apiKey: "test-key-not-real", fetchImpl: failing, maxRetries: 0 });
    const orca = await fetchTokenFacts(client, PRO_MINTS.orca, () => PRO_RECORDED_AT);
    expect(orca.dataGaps).toEqual([
      "Coingecko's list of team, treasury and locked wallets could not be loaded, so none were left out of the biggest-wallets count.",
    ]);
    expect(orca.nonCirculatingHolders).toBeNull();
    expect(orca.top10HolderPct).toBe(62.3308);
  });

  it("the Demo plan never asks for it", async () => {
    const demo = createReplayStack("http");
    await fetchTokenFacts(demo.client, MINTS.bonk, demo.now);
    expect(demo.replay.calls.some((c) => c.includes("supply_breakdown") || c.includes("top_holders"))).toBe(false);
  });
});
