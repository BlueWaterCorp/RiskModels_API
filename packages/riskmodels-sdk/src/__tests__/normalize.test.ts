import { describe, expect, it } from "vitest";
import { RiskModelsClient } from "../client";
import { normalizeAnalyzePortfolioResult, normalizeDecomposeResult, normalizeHedgeLevel, normalizeHedgePositionResult } from "../normalize";

describe("normalizeHedgeLevel", () => {
  it("defaults missing level to L3", () => {
    expect(normalizeHedgeLevel(undefined)).toBe("L3");
    expect(normalizeHedgeLevel(null)).toBe("L3");
    expect(normalizeHedgeLevel("")).toBe("L3");
  });

  it("accepts L1/L2/L3 case-insensitively", () => {
    expect(normalizeHedgeLevel("l2")).toBe("L2");
    expect(normalizeHedgeLevel(" L3 ")).toBe("L3");
  });

  it("rejects invalid levels", () => {
    expect(() => normalizeHedgeLevel("L4")).toThrow(/expected L1, L2, or L3/);
    expect(() => normalizeHedgeLevel("market")).toThrow(/expected L1, L2, or L3/);
  });
});

/** NVDA on 2026-12-18: the recommended level is L2 and its SPY leg is a small long. */
const exposure = {
  market: { er: 0.4665, hr: -0.8429, hedge_etf: "SPY" },
  sector: { er: 0.0739, hr: 0.4372, hedge_etf: "XLK" },
  subsector: { er: 0.0239, hr: -0.8319, hedge_etf: "SMH" },
  residual: { er: 0.4358, hr: null, hedge_etf: null },
};
const L2 = {
  market_hr: 0.02912,
  sector_hr: -1.20995,
  subsector_hr: null,
  market_er: 0.4665,
  sector_er: 0.0739,
  subsector_er: null,
  residual_er: 0.4596,
  hedge_etfs: { market: "SPY", sector: "XLK", subsector: null },
};
const call = { method: "POST" as const, path: "/decompose", base_url: "https://riskmodels.app/api" };
it("aggregates successful names at their share of the submitted book", () => {
  const level = { ...L2, market_hr: -1 };
  const raw = { results: {
    NVDA: { ticker: "NVDA", hedge_levels: { L1: level, L2, L3: level } },
    FB: { status: "error" },
  } };
  const result = normalizeAnalyzePortfolioResult(raw, call, { NVDA: 0.6, FB: 0.4 });
  expect(result.normalized.portfolio).toMatchObject({
    weights_effective: { NVDA: 0.6 },
    portfolio_hedge_levels: { L1: { market_hr: -0.6 } },
  });
});

it("uses the whole dollar book for partial hedge ratios and sizes trades on covered dollars", async () => {
  const level = { ...L2, market_hr: -1 };
  const client = new RiskModelsClient({
    apiKey: "test",
    fetch: async () => Response.json({ results: {
      AAPL: { ticker: "AAPL", hedge_levels: { L1: level, L2: level, L3: level } },
      FB: { status: "error" },
    } }),
  });
  const result = await client.hedgePortfolio([{ ticker: "AAPL", dollars: 60 }, { ticker: "FB", dollars: 40 }], { level: "L1" });
  expect(result.normalized.portfolio).toMatchObject({
    portfolio_hedge_levels: { L1: { market_hr: -0.6 } },
    hedge_notionals_usd_aggregate: { SPY: -60 },
  });
});

const hedge = (hedge_levels?: unknown) =>
  normalizeHedgePositionResult({ ticker: "NVDA", exposure, hedge_levels }, call, 10_000);

describe("recommended hedge", () => {
  it("gives side and dollars at the recommended level and keeps the L3 amounts", () => {
    const result = hedge({ L2, recommended_level: "L2" });
    expect(result.normalized.recommended_hedge).toEqual({
      level: "L2",
      position_usd: 10_000,
      legs: [
        { etf: "SPY", side: "long", dollars: 291.2, hedge_ratio: 0.02912 },
        { etf: "XLK", side: "short", dollars: 12_099.5, hedge_ratio: -1.20995 },
      ],
      variance_remaining: 0.4596,
    });
    expect(result.normalized.components[0]!.hedge_notional).toBeCloseTo(8429);
    expect(result.plain_english).toContain("(L2): short $12,100 of XLK and long $291 of SPY.");
    expect(result.plain_english).toContain("left 46.0% of the stock's return variance, which is 32% lower volatility");
  });

  it("recommends nothing when no level is named", () => {
    for (const levels of [undefined, { L2, recommended_level: null }, { recommended_level: "L2" }]) {
      const result = hedge(levels);
      expect(result.normalized.recommended_hedge).toBeUndefined();
      expect(result.plain_english).toContain("No recommended hedge level");
    }
  });
});

describe("decomposition summary", () => {
  it("states each share and calls the residual unexplained", () => {
    const text = normalizeDecomposeResult({ ticker: "NVDA", exposure }, call).plain_english;
    expect(text).toContain("market (SPY) 46.7%, sector (XLK) 7.4%, subsector (SMH) 2.4%.");
    expect(text).toContain("The remaining 43.6% is not explained by these ETFs");
  });
});
