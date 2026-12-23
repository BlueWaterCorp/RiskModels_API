import { describe, expect, it } from "vitest";

import { hedgePlanFromDecompose, riskComparisonFromBatch, riskCompositionFromDecompose, stockRiskFromMetrics } from "../risk-and-hedge.js";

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

/** The whole answer except the question it suggests, which is where hedging may be named. */
const withoutQuestion = ({ follow_up_question: _q, ...rest }: { follow_up_question?: string }) => JSON.stringify(rest);
const HEDGE_DATA = /hedge|SPY|XL[A-Z]+|IYK|PBJ|L[123]\b|lstar|_hr\b|cfr|_rr\b/i;

describe("riskCompositionFromDecompose", () => {
  const risk = riskCompositionFromDecompose(COST, apiCall);

  it("answers a risk question without ETFs, hedge ratios or hedge levels", () => {
    expect(withoutQuestion(risk)).not.toMatch(HEDGE_DATA);
    expect(risk.follow_up_question).toBe("How would I hedge a position in COST?");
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

// Coca-Cola, live response of 2026-12-21.
const KO_METRICS = {
  vol_23d: 0.152188986539841, vol_252d_ann: 0.19086778195150045, stock_var: 0.000143538869451731,
  l1_mkt_hr: 0.123615227639675, l1_cfr: -0.0007, l1_rr: -0.0057, lstar_rr: -0.0057, lstar_level: 1,
  l3_mkt_hr: 0.123376734554768, l3_sec_hr: -0.781860172748566, l3_sub_hr: -0.056560792028904,
  l3_mkt_er: 0.0108107179403305, l3_sec_er: 0.556611120700836, l3_sub_er: -0.00585120357573032, l3_res_er: 0.438429325819016,
  l1_mkt_beta: -0.123615227639675, l2_sec_beta: 0.8223,
};
const KO_LEVELS = { L2: { sector_hr: -0.82, hedge_etfs: { market: "SPY", sector: "XLP", subsector: null } }, recommended_level: "L1" };
const KO_SHARES = [1.1, 55.7, 0, 43.8];

describe("stockRiskFromMetrics", () => {
  const raw = {
    symbol: "BW-X", ticker: "KO", teo: "2026-12-21", periodicity: "daily",
    metrics: { ...KO_METRICS, price_close: 92.78, market_cap: 399130492928, recommended_hedge_level: "L1", l1_hedge_gross: 0.12 },
    meta: { sector_etf: "XLP", subsector_etf: "PBJ", asset_type: "stock" },
    hedge_levels: KO_LEVELS, _metadata: { factors: ["SPY", "XLP", "PBJ"] }, _data_health: { l1_populated: true },
  };

  it("returns risk numbers with no hedge data", () => {
    const r = stockRiskFromMetrics(raw, apiCall);
    expect(withoutQuestion(r)).not.toMatch(HEDGE_DATA);
    expect(r).toMatchObject({ ticker: "KO", data_as_of: "2026-12-21", price_close: 92.78, market_cap: 399130492928, market_beta: KO_METRICS.l1_mkt_beta, vol_252d_ann: KO_METRICS.vol_252d_ann });
    expect(r.risk_shares.map((s) => s.share_of_risk_pct)).toEqual(KO_SHARES);
    expect(r.risk_shares[1]!.label).toBe("Consumer staples sector");
  });

  it("keeps identity and withheld-price disclosures", () => {
    const r = stockRiskFromMetrics({ ...raw, resolved_via: "share_class_sibling", price_withheld: true, price_withheld_reason: "share_class_sibling", metrics: { ...raw.metrics, price_close: null } }, apiCall);
    expect(r).toMatchObject({ resolved_via: "share_class_sibling", price_withheld: true, price_withheld_reason: "share_class_sibling", price_close: null });
  });
});

describe("riskComparisonFromBatch", () => {
  const ko = { ticker: "KO", status: "success", is_modelled_class: true, hedge_levels: KO_LEVELS, full_metrics: { date: "2026-12-21", volatility: 0.15, ...KO_METRICS }, meta: { market_etf: "SPY", sector_etf: "XLP" } };
  const noSector = { ...ko, ticker: "ZZZ", hedge_levels: { L2: { hedge_etfs: { sector: null } } }, meta: { sector_etf: "XLK" }, modelled_ticker: "ZZY" };
  const refused = { ticker: "OLD", status: "error", error: "Ticker refused", reason: "reassigned", refusal: { code: "reassigned" } };
  const r = riskComparisonFromBatch({ results: { KO: ko, ZZZ: noSector, OLD: refused }, _metadata: { data_as_of: "2026-12-21", factors: ["SPY"] } }, apiCall);

  it("puts the stocks side by side with no hedge data", () => {
    expect(withoutQuestion(r)).not.toMatch(HEDGE_DATA);
    expect(r.stocks[0]!.risk_shares.map((s) => s.share_of_risk_pct)).toEqual(KO_SHARES);
    expect(r.stocks[0]).toMatchObject({ vol_23d: KO_METRICS.vol_23d, market_beta: KO_METRICS.l1_mkt_beta });
    expect(r.chart_data).toHaveLength(8);
    expect(r.follow_up_question).toBe("How would I hedge a position in one of these stocks?");
  });

  it("does not name a sector the stock was never assigned", () => {
    expect(r.stocks[1]!.risk_shares[1]!.label).toBe("Sector");
    expect(r.stocks[1]).toMatchObject({ modelled_ticker: "ZZY" });
  });

  it("reports refused tickers with their reason, and suggests nothing when none succeeded", () => {
    expect(r.errors).toEqual([{ ticker: "OLD", error: "Ticker refused", reason: "reassigned", refusal: { code: "reassigned" } }]);
    const none = riskComparisonFromBatch({ results: { OLD: refused } }, apiCall);
    expect(none.follow_up_question).toBeUndefined();
    expect(none.plain_english).toContain("No risk split");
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
