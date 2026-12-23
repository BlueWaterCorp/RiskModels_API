import { describe, expect, it } from "vitest";

import { hedgePlanFromDecompose, riskCompositionFromDecompose } from "../risk-and-hedge.js";

const apiCall = { method: "POST" as const, path: "/decompose", base_url: "https://rm.test/api", curl: "curl" };

type Hr = [number, number | null, number | null];
/** POST /decompose body, from L1/L2/L3 hedge ratios and the four risk shares. */
function body(ticker: string, etfs: [string, string | null, string | null], hr: [Hr, Hr, Hr], er: number[], pick: string | null) {
  const level = (n: number) => ({
    market_hr: hr[n]![0],
    sector_hr: hr[n]![1],
    subsector_hr: hr[n]![2],
    residual_er: 1 - er.slice(0, n + 1).reduce((a, b) => a + b, 0),
    hedge_etfs: { market: etfs[0], sector: n > 0 ? etfs[1] : null, subsector: n > 1 ? etfs[2] : null },
  });
  return {
    ticker,
    symbol: "BW-X",
    data_as_of: "2026-12-21",
    exposure: {
      market: { er: er[0], hr: hr[2][0], hedge_etf: etfs[0] },
      sector: { er: er[1], hr: hr[2][1], hedge_etf: etfs[1] },
      subsector: { er: er[2], hr: hr[2][2], hedge_etf: etfs[2] },
      residual: { er: er[3], hr: null, hedge_etf: null },
    },
    hedge: { SPY: hr[2][0] },
    hedge_levels: { L1: level(0), L2: level(1), L3: level(2), recommended_level: pick, statistical_lstar: pick },
    data_quality_flags: [] as string[],
    _metadata: { factors: etfs },
  };
}

// Costco, live response of 2026-12-21.
const COST = body(
  "COST",
  ["SPY", "XLP", "IYK"],
  [
    [-0.0578671656548977, null, null],
    [-0.0641957893967628, -0.896960854530334, null],
    [-0.0283983554691076, -1.65501523017883, 0.86041122674942],
  ],
  [-0.00471422402188182, 0.448312640190125, 0.0432327426970005, 0.513168811798096],
  "L1",
);

describe("riskCompositionFromDecompose", () => {
  const risk = riskCompositionFromDecompose(COST, apiCall);

  it("answers a risk question without ETFs, hedge ratios or hedge levels", () => {
    expect(JSON.stringify(risk)).not.toMatch(/hedge|SPY|XLP|IYK|L[123]\b|lstar|_hr\b/i);
    expect(risk.risk_shares.map((s) => [s.label, s.share_of_risk_pct])).toEqual([
      ["Overall market", 0],
      ["Consumer staples sector", 44.8],
      ["Subsector", 4.3],
      ["Residual", 51.3],
    ]);
    expect(risk.plain_english).toBe(
      "Almost none of COST's risk came from the overall market over the past year (about 0%). Beyond the market, the consumer staples sector explained 45% and its subsector 4%. The other 51% is residual, meaning none of these explains it. This describes the past year and is not a forecast.",
    );
  });

  it("says when a below-zero estimate is shown as 0", () => {
    expect(risk.notes.join(" ")).toContain("overall market was slightly below zero");
  });

  it("does not treat a missing share as zero", () => {
    const missing = structuredClone(COST) as any;
    missing.exposure.market.er = null;
    const r = riskCompositionFromDecompose(missing, apiCall);
    expect(r.risk_shares[0]!.share_of_risk_pct).toBeNull();
    expect(r.plain_english).toContain("incomplete");
  });

  it("keeps identity disclosures and quality flags on both answers", () => {
    const raw = { ...COST, resolved_via: "share_class_sibling", modelled_ticker: "GOOGL", ticker_reassigned: true, data_quality_flags: ["x"] };
    for (const r of [riskCompositionFromDecompose(raw, apiCall), hedgePlanFromDecompose(raw, apiCall)]) {
      expect(r).toMatchObject({ modelled_ticker: "GOOGL", ticker_reassigned: true, data_quality_flags: ["x"] });
    }
  });
});

describe("hedgePlanFromDecompose", () => {
  const plan = hedgePlanFromDecompose(COST, apiCall, 10000);
  const at = (id: string) => plan.hedge_levels.find((l) => l.level === id)!;

  it("splits each ETF position into market, sector and subsector weight", () => {
    const rows = at("L3").positions.map((p) => [p.etf, p.side, p.position_pct, p.dollars, p.market_wt_pct, p.sector_wt_pct, p.subsector_wt_pct]);
    expect(rows).toEqual([
      ["XLP", "short", -165.5, 16550, 1.2, -165.5, 0],
      ["IYK", "long", 86, 8604, -4.1, 75.8, 86],
      ["SPY", "short", -2.8, 284, -2.8, 0, 0],
    ]);
  });

  it("totals the same market weight at every level, minus the stock's own exposure", () => {
    expect(plan.hedge_levels.map((l) => l.total_market_wt_pct)).toEqual([-5.8, -5.8, -5.8]);
    expect(at("L3")).toMatchObject({ total_sector_wt_pct: -89.7, total_subsector_wt_pct: 86, etf_trades_pct: 254.4 });
    for (const l of plan.hedge_levels) {
      const sum = l.positions.reduce((a, p) => a + p.market_wt_pct!, 0);
      expect(Math.abs(sum - l.total_market_wt_pct)).toBeLessThan(0.2);
    }
  });

  it("says plainly when the model's pick did not reduce risk, and shows one for comparison", () => {
    expect(plan.model_pick).toBe("L1");
    expect(plan.model_pick_reduces_risk).toBe(false);
    expect(plan.hedge_levels.map((l) => l.risk_left_pct)).toEqual([100.5, 55.6, 51.3]);
    expect(plan.plain_english).toBe(
      "For a $10,000 long position in COST, the model picks L1: short $579 of SPY. Over the past year that hedge did not reduce the stock's risk. For comparison, L2 (short $8,970 of XLP, short $642 of SPY) left 55.6% of its variance.",
    );
  });

  it("works without a position size", () => {
    const p = hedgePlanFromDecompose(COST, apiCall);
    expect(p.hedge_levels[0]!.positions[0]).not.toHaveProperty("dollars");
    expect(p.plain_english).toContain("short SPY worth 5.8% of the position");
  });

  it("merges a sector and subsector leg in the same ETF into one position", () => {
    const same = body("X", ["SPY", "XLE", "XLE"], [[-0.9, null, null], [-0.5, -0.8, null], [-0.5, -0.8, -0.1]], [0.3, 0.3, 0.01, 0.39], "L2");
    const l3 = hedgePlanFromDecompose(same, apiCall).hedge_levels[2]!;
    expect(l3.positions.map((p) => [p.etf, p.position_pct])).toEqual([["XLE", -90], ["SPY", -50]]);
  });

  it("leaves the market split null when the sector hedge is too small to support it", () => {
    const tiny = body("X", ["SPY", "XLK", "IGV"], [[-1, null, null], [-0.99, -0.01, null], [-0.4, -0.3, -0.5]], [0.3, 0.0, 0.2, 0.5], "L3");
    const p = hedgePlanFromDecompose(tiny, apiCall);
    const l3 = p.hedge_levels[2]!;
    expect(l3.positions.filter((x) => x.etf !== "SPY").every((x) => x.market_wt_pct === null)).toBe(true);
    expect(l3.total_market_wt_pct).toBe(-100);
    expect(p.notes.join(" ")).toContain("too small to split");
  });

  it("omits a level with a missing ratio instead of reading it as zero", () => {
    const gap = structuredClone(COST) as any;
    gap.hedge_levels.L3.subsector_hr = null;
    expect(hedgePlanFromDecompose(gap, apiCall).hedge_levels.map((l) => l.level)).toEqual(["L1", "L2"]);
    expect(hedgePlanFromDecompose({ ticker: "X" }, apiCall).plain_english).toContain("No ETF hedge is available");
  });
});
