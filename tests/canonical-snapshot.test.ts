import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCanonicalPortfolioSnapshot, resolveSnapshotPortfolioToWeights } from "@/lib/portfolio/canonical-snapshot";
import { runPortfolioRiskComputation } from "@/lib/portfolio/portfolio-risk-core";
import { fetchBatchHistory, fetchLatestMetricsWithFallback, resolveSymbolsByTickers } from "@/lib/dal/risk-engine-v3";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import type { SecurityHistoryRow, SymbolRegistryRow } from "@/lib/dal/risk-engine-v3";

vi.mock("@/lib/portfolio/portfolio-risk-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/portfolio/portfolio-risk-core")>();
  return { ...actual, runPortfolioRiskComputation: vi.fn() };
});

vi.mock("@/lib/dal/risk-engine-v3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dal/risk-engine-v3")>();
  return { ...actual, fetchBatchHistory: vi.fn(), fetchLatestMetricsWithFallback: vi.fn(), resolveSymbolsByTickers: vi.fn() };
});

vi.mock("@/lib/dal/risk-metadata", () => ({
  getRiskMetadata: vi.fn().mockResolvedValue({
    model_version: "ERM3-L3-test",
    data_as_of: "2026-01-15",
    factor_set_id: "SPY_uni_mc_3000",
    universe_size: 3000,
    wiki_uri: "https://riskmodels.net/docs",
    factors: ["SPY"],
  }),
}));

const mockCoreOk = {
  status: "ok" as const,
  fetchLatencyMs: 1,
  portfolioER: {
    market: 0.6,
    sector: 0.15,
    subsector: 0.1,
    residual: 0.15,
    er_coverage: 1,
    names_covered: 1,
    names_total: 1,
    aggregation: "covered_weights_not_renormalized" as const,
    data_quality_flags: [],
  },
  systematic: 0.85,
  portfolioVol: 0.22,
  erCoverage: 1,
  volCoverage: 1,
  aggregation: "covered_weights_not_renormalized" as const,
  data_quality_flags: [],
  weights: new Map([["MSFT", 1]]),
  perTicker: {
    MSFT: {
      weight: 1,
      symbol: "FSYM_MSFT",
      teo: "2026-01-14",
      l3_mkt_er: 0.6,
      l3_sec_er: 0.15,
      l3_sub_er: 0.1,
      l3_res_er: 0.15,
      l3_mkt_hr: 0.9,
      l3_sec_hr: 0.1,
      l3_sub_hr: 0.05,
      vol_23d: 0.2,
      price_close: 300,
    },
  },
  summary: { total_positions: 1, resolved: 1, errors: 0 },
  errorsList: [],
  timeSeriesData: [
    { date: "2026-01-10", market_er: 0.4, sector_er: 0.2, subsector_er: 0.2, residual_er: 0.2, systematic_er: 0.8, er_coverage: 1, data_quality_flags: [] },
  ],
};

function historyRowsForOneTicker(
  symbol: string,
  teos: string[],
  daily: { g: number; l1: number; l2: number; l3: number; rr: number; vol: number }[],
): SecurityHistoryRow[] {
  const keys = ["returns_gross", "l1_fr", "l2_fr", "l3_fr", "l3_rr", "vol_23d"] as const;
  const out: SecurityHistoryRow[] = [];
  for (let i = 0; i < teos.length; i++) {
    const t = teos[i]!;
    const d = daily[i]!;
    const vals = [d.g, d.l1, d.l2, d.l3, d.rr, d.vol];
    for (let k = 0; k < keys.length; k++) {
      out.push({
        symbol,
        teo: t,
        periodicity: "daily",
        metric_key: keys[k],
        metric_value: vals[k]!,
      });
    }
  }
  return out;
}

describe("buildCanonicalPortfolioSnapshot", () => {
  beforeEach(() => {
    vi.mocked(runPortfolioRiskComputation).mockReset();
    vi.mocked(runPortfolioRiskComputation).mockResolvedValue(mockCoreOk);
    const msftRow: SymbolRegistryRow = {
      symbol: "FSYM_MSFT",
      ticker: "MSFT",
      name: "Microsoft",
      asset_type: "stock",
      sector_etf: "XLK",
      subsector_etf: "SOXX",
      is_adr: false,
      is_modelled_class: true,
      modelled_ticker: null,
      share_class: null,
      modelled_share_class: null,
    };
    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(
      new Map<string, SymbolRegistryRow>([["MSFT", msftRow]]),
    );
    const teos = ["2026-01-10", "2026-01-11", "2026-01-12", "2026-01-13", "2026-01-14"];
    // l1_fr/l2_fr/l3_fr are per-level *incremental* legs, so g = l1 + l2 + l3 + rr.
    const daily = teos.map(() => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }));
    vi.mocked(fetchBatchHistory).mockResolvedValue(
      historyRowsForOneTicker("FSYM_MSFT", teos, daily),
    );
  });

  it("returns strict top-level shape with concentration flags and systematic risk share", async () => {
    const r = await buildCanonicalPortfolioSnapshot({
      positions: [{ ticker: "MSFT", weight: 1 }],
      lookbackDays: 5,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { body } = r;
    expect(body.snapshot).toBeDefined();
    expect(body.time_behavior).toBeDefined();
    expect(body.attribution).toBeDefined();
    expect(body.risk_summary).toBeDefined();
    expect(body.metadata).toBeDefined();
    expect(body.snapshot.variance_decomposition.systematic).toBeCloseTo(0.85);
    expect(body.risk_summary.concentration.high_single_name).toBe(true);
    expect(body.risk_summary.concentration.high_layer_concentration).toBe(true);
    expect(body.risk_summary.systematic_risk_share).toBeCloseTo(0.85 / (0.85 + 0.15));
    expect(body.time_behavior.cumulative_return.length).toBe(5);
    expect(body.time_behavior.drawdown.length).toBe(5);
    expect(getRiskMetadata).toHaveBeenCalled();
  });

  it("builds attribution strips from the per-level incremental legs (gross = m + s + u + r)", async () => {
    const r = await buildCanonicalPortfolioSnapshot({
      positions: [{ ticker: "MSFT", weight: 1 }],
      lookbackDays: 5,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const att = r.body.attribution;
    // Single holding, weight 1 → strips are the raw per-level legs.
    expect(att.market[0]).toBeCloseTo(0.006, 10);
    expect(att.sector[0]).toBeCloseTo(0.0015, 10); // l2_fr directly, NOT l2_fr - l1_fr
    expect(att.subsector[0]).toBeCloseTo(0.0005, 10); // l3_fr directly, NOT l3_fr - l2_fr
    expect(att.residual[0]).toBeCloseTo(0.002, 10);
    for (let i = 0; i < att.gross.length; i++) {
      const sum = att.market[i]! + att.sector[i]! + att.subsector[i]! + att.residual[i]!;
      expect(att.gross[i]).toBeCloseTo(sum, 10);
    }
  });

  it("fills time_behavior when one of six holdings has no batch history (80% coverage tier)", async () => {
    const tickers = ["TKA", "TKB", "TKC", "TKD", "TKE", "TKF"] as const;
    const w = 1 / 6;
    const tickerRow = (ticker: string, symbol: string) => ({
      weight: w,
      symbol,
      teo: "2026-01-14",
      l3_mkt_er: 0.6,
      l3_sec_er: 0.15,
      l3_sub_er: 0.1,
      l3_res_er: 0.15,
      l3_mkt_hr: 0.9,
      l3_sec_hr: 0.1,
      l3_sub_hr: 0.05,
      vol_23d: 0.2,
      price_close: 100,
    });
    vi.mocked(runPortfolioRiskComputation).mockResolvedValue({
      ...mockCoreOk,
      weights: new Map(tickers.map((ticker) => [ticker, w])),
      perTicker: Object.fromEntries(
        tickers.map((t, i) => [
          t,
          tickerRow(t, `FSYM_${t}_${i}`),
        ]),
      ),
      summary: { total_positions: 6, resolved: 6, errors: 0 },
    });

    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(
      new Map(
        tickers.map((t, i) => [
          t,
          {
            symbol: `FSYM_${t}_${i}`,
            ticker: t,
            name: t,
            asset_type: "stock",
            sector_etf: "XLK",
            subsector_etf: "SOXX",
            is_adr: false,
            is_modelled_class: true,
            modelled_ticker: null,
            share_class: null,
            modelled_share_class: null,
          } satisfies SymbolRegistryRow,
        ]),
      ),
    );

    const teos = ["2026-01-10", "2026-01-11", "2026-01-12", "2026-01-13", "2026-01-14"];
    const daily = teos.map(() => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }));

    /** No rows for `TKF` — strict aggregation would omit every calendar day (<100% strip coverage). */
    const mergedHistory = tickers.slice(0, 5).flatMap((t, i) =>
      historyRowsForOneTicker(`FSYM_${t}_${i}`, teos, daily),
    );
    vi.mocked(fetchBatchHistory).mockResolvedValue(mergedHistory);

    const positions = tickers.map((t) => ({ ticker: t, weight: w }));
    const r = await buildCanonicalPortfolioSnapshot({
      positions,
      lookbackDays: 5,
      mode: "frozen",
      benchmark: null,
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;

    expect(r.body.time_behavior.teo.length).toBe(5);
    expect(r.body.time_behavior.cumulative_return.length).toBe(5);
    expect(r.body.attribution.gross.length).toBe(5);
    expect(typeof r.body.risk_summary.time_series_caveat).toBe("string");
    expect(r.body.risk_summary.time_series_caveat).toContain("80%");
  });

  it("gives a shared model symbol's history to both share classes (GOOG + GOOGL)", async () => {
    const holding = (w: number, symbol: string) => ({ ...mockCoreOk.perTicker.MSFT, weight: w, symbol });
    vi.mocked(runPortfolioRiskComputation).mockResolvedValue({
      ...mockCoreOk,
      weights: new Map([["GOOG", 0.3], ["GOOGL", 0.3], ["MSFT", 0.4]]),
      perTicker: { GOOG: holding(0.3, "FSYM_GOOG"), GOOGL: holding(0.3, "FSYM_GOOG"), MSFT: holding(0.4, "FSYM_MSFT") },
      summary: { total_positions: 3, resolved: 3, errors: 0 },
    });
    const teos = ["2026-01-10", "2026-01-11", "2026-01-12", "2026-01-13", "2026-01-14"];
    const daily = teos.map(() => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }));
    vi.mocked(fetchBatchHistory).mockResolvedValue([
      ...historyRowsForOneTicker("FSYM_GOOG", teos, daily),
      ...historyRowsForOneTicker("FSYM_MSFT", teos, daily),
    ]);

    const r = await buildCanonicalPortfolioSnapshot({
      positions: [{ ticker: "GOOG", weight: 0.3 }, { ticker: "GOOGL", weight: 0.3 }, { ticker: "MSFT", weight: 0.4 }],
      lookbackDays: 5,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Both halves carry the series: full coverage, no reweighting caveat.
    expect(r.body.risk_summary.time_series_caveat).toBeUndefined();
    expect(r.body.attribution.gross.length).toBe(5);
    for (const g of r.body.attribution.gross) expect(g).toBeCloseTo(0.01, 10);
    expect(vi.mocked(fetchBatchHistory).mock.lastCall![0]).toEqual(["FSYM_GOOG", "FSYM_MSFT"]);
    // One series held twice is one name for the concentration flag: 30% + 30%
    // crosses 40% though neither row does, and MSFT alone sits at 40%.
    expect(r.body.risk_summary.concentration.high_single_name).toBe(true);
    // Residual concentration counts Alphabet once: (0.6^2 + 0.4^2) x 15%.
    expect(r.body.snapshot.diversification.correlation_adjusted.residual_er).toBeCloseTo(0.52 * 0.15, 10);
  });

  it("counts a missing holding's weight in the single-name flag and names a projected class's series", async () => {
    vi.mocked(runPortfolioRiskComputation).mockResolvedValue({
      ...mockCoreOk,
      weights: new Map([["BRK-A", 0.2], ["UNKNOWN", 0.8]]),
      perTicker: { "BRK-A": { ...mockCoreOk.perTicker.MSFT, weight: 0.2, symbol: "FSYM_BRKB", modelled_ticker: "BRK-B", price_close: null, price_withheld: true } },
      summary: { total_positions: 2, resolved: 1, errors: 1 },
      errorsList: [{ ticker: "UNKNOWN", weight: 0.8, error: "Symbol not found", reason: "symbol_not_found" }],
    });
    vi.mocked(fetchBatchHistory).mockResolvedValue(
      historyRowsForOneTicker("FSYM_BRKB", ["2026-01-13", "2026-01-14"], [0, 1].map(() => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }))),
    );
    const r = await buildCanonicalPortfolioSnapshot({
      positions: [{ ticker: "BRK-A", weight: 0.2 }, { ticker: "UNKNOWN", weight: 0.8 }],
      lookbackDays: 2,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.risk_summary.concentration.high_single_name).toBe(true);
    expect(r.body.snapshot.positions).toEqual([expect.objectContaining({ ticker: "BRK-A", modelled_ticker: "BRK-B" })]);
  });

  it("does not flag a shared series that is 40% up to rounding noise", async () => {
    const msft = mockCoreOk.perTicker.MSFT;
    const w: Record<string, number> = { GOOG: 0.2, GOOGL: 0.2 + 1e-12, AAPL: 0.3, MSFT: 0.3 - 1e-12 };
    vi.mocked(runPortfolioRiskComputation).mockResolvedValue({
      ...mockCoreOk,
      weights: new Map(Object.entries(w)),
      perTicker: Object.fromEntries(Object.entries(w).map(([t, x]) => [t, { ...msft, weight: x, symbol: t === "GOOGL" ? "FSYM_GOOG" : `FSYM_${t}` }])),
      summary: { total_positions: 4, resolved: 4, errors: 0 },
    });
    const teos = ["2026-01-13", "2026-01-14"];
    const daily = teos.map(() => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }));
    vi.mocked(fetchBatchHistory).mockResolvedValue(["GOOG", "AAPL", "MSFT"].flatMap((t) => historyRowsForOneTicker(`FSYM_${t}`, teos, daily)));
    const r = await buildCanonicalPortfolioSnapshot({
      positions: Object.entries(w).map(([ticker, weight]) => ({ ticker, weight })),
      lookbackDays: 2,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.risk_summary.concentration.high_single_name).toBe(false);
  });

  it("nets repeated lots of one ticker before weighting daily returns and positions", async () => {
    const msft = mockCoreOk.perTicker.MSFT;
    vi.mocked(runPortfolioRiskComputation).mockResolvedValue({
      ...mockCoreOk,
      weights: new Map([["GOOG", 0.5], ["MSFT", 0.5]]),
      perTicker: { GOOG: { ...msft, weight: 0.5, symbol: "FSYM_GOOG" }, MSFT: { ...msft, weight: 0.5 } },
      summary: { total_positions: 3, resolved: 2, errors: 0 },
    });
    const teos = ["2026-01-12", "2026-01-13", "2026-01-14"];
    const up = teos.map(() => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }));
    const flat = teos.map(() => ({ g: 0, l1: 0, l2: 0, l3: 0, rr: 0, vol: 0.2 }));
    vi.mocked(fetchBatchHistory).mockResolvedValue([
      ...historyRowsForOneTicker("FSYM_GOOG", teos, up),
      ...historyRowsForOneTicker("FSYM_MSFT", teos, flat),
    ]);
    const r = await buildCanonicalPortfolioSnapshot({
      positions: [{ ticker: "GOOG", weight: 0.1 }, { ticker: "GOOG", weight: 0.4 }, { ticker: "MSFT", weight: 0.5 }],
      lookbackDays: 3,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.attribution.gross).toHaveLength(3);
    for (const g of r.body.attribution.gross) expect(g).toBeCloseTo(0.005, 12);
    expect(r.body.snapshot.positions.map((p) => [p.ticker, p.weight])).toEqual([["GOOG", 0.5], ["MSFT", 0.5]]);
  });

  it("refuses to value a projected share class's share count at its sibling's price (BRK-A)", async () => {
    vi.mocked(fetchLatestMetricsWithFallback).mockReset();
    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(
      new Map<string, SymbolRegistryRow>([[
        "BRK-A",
        {
          symbol: "FSYM_BRKB", ticker: "BRK-A", name: "Berkshire Hathaway", asset_type: "stock",
          sector_etf: "XLF", subsector_etf: "KIE", is_adr: false,
          is_modelled_class: false, modelled_ticker: "BRK-B", share_class: "A", modelled_share_class: "B",
        },
      ]]),
    );
    const r = await resolveSnapshotPortfolioToWeights([{ ticker: "BRK-A", shares: 2 }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/BRK-A is modelled through BRK-B.*portfolio as weights/);
    expect(r.details).toEqual([
      expect.objectContaining({ ticker: "BRK-A", reason: "price_unavailable", detail: expect.stringMatching(/BRK-B.*portfolio as weights/) }),
    ]);
    expect(fetchLatestMetricsWithFallback).not.toHaveBeenCalled();
  });

  // TALK's last close and AAPL's are as served on 2026-12-29.
  it("refuses to value a share count at a last close more than a week before the data date (TALK)", async () => {
    vi.mocked(getRiskMetadata).mockResolvedValueOnce({ data_as_of: "2026-12-28" } as never);
    const row = (ticker: string): SymbolRegistryRow => ({
      symbol: ticker, ticker, name: ticker, asset_type: "stock", sector_etf: null, subsector_etf: null, is_adr: false,
      is_modelled_class: true, modelled_ticker: ticker, share_class: null, modelled_share_class: null,
    });
    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(new Map([["TALK", row("TALK")], ["AAPL", row("AAPL")]]));
    vi.mocked(fetchLatestMetricsWithFallback).mockImplementation(async (symbol) =>
      symbol === "TALK" ? { teo: "2026-09-14", metrics: { price_close: 13.5500001907349 } } : { teo: "2026-12-28", metrics: { price_close: 343.760009765625 } });
    const r = await resolveSnapshotPortfolioToWeights([{ ticker: "TALK", shares: 10 }, { ticker: "AAPL", shares: 10 }]);
    expect(r).toMatchObject({ ok: false, status: 400, error: expect.stringMatching(/TALK: TALK's last close is dated 2026-09-14.*data date is 2026-12-28/) });
    if (!r.ok) expect(r.details).toEqual([expect.objectContaining({ ticker: "TALK", reason: "price_unavailable" })]);
  });

  it("slices to lookback length", async () => {
    const teos = Array.from({ length: 20 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
    const daily = teos.map(() => ({ g: 0, l1: 0, l2: 0, l3: 0, rr: 0, vol: 0.2 }));
    vi.mocked(fetchBatchHistory).mockResolvedValue(
      historyRowsForOneTicker("FSYM_MSFT", teos, daily),
    );
    const r = await buildCanonicalPortfolioSnapshot({
      positions: [{ ticker: "MSFT", weight: 1 }],
      lookbackDays: 3,
      mode: "frozen",
      benchmark: null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.time_behavior.teo.length).toBe(3);
    expect(r.body.attribution.gross.length).toBe(3);
  });

  describe("coverage tier is picked on days inside the lookback", () => {
    // MSFT (95%) has every day; NEW (5%) only the days in `newDays`.
    const teos = Array.from({ length: 30 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
    const run = async (newDays: string[]) => {
      const holding = (weight: number, symbol: string) => ({ ...mockCoreOk.perTicker.MSFT, weight, symbol });
      vi.mocked(runPortfolioRiskComputation).mockResolvedValue({
        ...mockCoreOk,
        weights: new Map([["MSFT", 0.95], ["NEW", 0.05]]),
        perTicker: { MSFT: holding(0.95, "FSYM_MSFT"), NEW: holding(0.05, "FSYM_NEW") },
        summary: { total_positions: 2, resolved: 2, errors: 0 },
      } as never);
      const daily = (n: number) => Array.from({ length: n }, () => ({ g: 0.01, l1: 0.006, l2: 0.0015, l3: 0.0005, rr: 0.002, vol: 0.2 }));
      vi.mocked(fetchBatchHistory).mockResolvedValue([
        ...historyRowsForOneTicker("FSYM_MSFT", teos, daily(teos.length)),
        ...historyRowsForOneTicker("FSYM_NEW", newDays, daily(newDays.length)),
      ]);
      const r = await buildCanonicalPortfolioSnapshot({
        positions: [{ ticker: "MSFT", weight: 0.95 }, { ticker: "NEW", weight: 0.05 }],
        lookbackDays: 20, mode: "frozen", benchmark: null,
      });
      if (!r.ok) throw new Error(r.error);
      return r.body;
    };

    it("one old fully covered day does not replace twenty recent days", async () => {
      const body = await run([teos[0]!]);
      expect(body.time_behavior.teo).toEqual(teos.slice(-20));
      expect(JSON.stringify(body)).toContain("at least 94%");
    });

    it("keeps full coverage when it has at least half the lookback", async () => {
      const body = await run(teos.slice(-10));
      expect(body.time_behavior.teo).toEqual(teos.slice(-10));
      expect(JSON.stringify(body)).not.toContain("at least 94%");
    });

    it("never fills the series with days from before the lookback", async () => {
      const body = await run([...teos.slice(0, 10), ...teos.slice(-10)]);
      expect(body.time_behavior.teo).toEqual(teos.slice(-10));
      expect(body.attribution.gross).toHaveLength(10);
    });

    it("loosens when full coverage has fewer than half the lookback", async () => {
      const body = await run(teos.slice(-9));
      expect(body.time_behavior.teo).toEqual(teos.slice(-20));
    });
  });

  // L.8-v2 #2 — benchmark resolution via the catalog mirror.
  describe("benchmark_context_id (L.8-v2 #2)", () => {
    it("null benchmark → benchmark_context_id is null on snapshot + metadata", async () => {
      const r = await buildCanonicalPortfolioSnapshot({
        positions: [{ ticker: "MSFT", weight: 1 }],
        lookbackDays: 5,
        mode: "frozen",
        benchmark: null,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.snapshot.benchmark).toBeNull();
      expect(r.body.snapshot.benchmark_context_id).toBeNull();
      expect(r.body.metadata.benchmark).toBeNull();
      expect(r.body.metadata.benchmark_context_id).toBeNull();
    });

    it("alias 'SPY' resolves to BW-BENCH-SPY; raw string still echoed", async () => {
      const r = await buildCanonicalPortfolioSnapshot({
        positions: [{ ticker: "MSFT", weight: 1 }],
        lookbackDays: 5,
        mode: "frozen",
        benchmark: "SPY",
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.snapshot.benchmark).toBe("SPY");
      expect(r.body.snapshot.benchmark_context_id).toBe("BW-BENCH-SPY");
      expect(r.body.metadata.benchmark).toBe("SPY");
      expect(r.body.metadata.benchmark_context_id).toBe("BW-BENCH-SPY");
    });

    it("alias '70/30' resolves to BW-BENCH-EQ70-30 (blend kind)", async () => {
      const r = await buildCanonicalPortfolioSnapshot({
        positions: [{ ticker: "MSFT", weight: 1 }],
        lookbackDays: 5,
        mode: "frozen",
        benchmark: "70/30",
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.snapshot.benchmark).toBe("70/30");
      expect(r.body.snapshot.benchmark_context_id).toBe("BW-BENCH-EQ70-30");
    });

    it("bw-bench id passthrough is uppercased + preserved as benchmark_context_id", async () => {
      const r = await buildCanonicalPortfolioSnapshot({
        positions: [{ ticker: "MSFT", weight: 1 }],
        lookbackDays: 5,
        mode: "frozen",
        benchmark: "BW-BENCH-EQ70-30",
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.snapshot.benchmark).toBe("BW-BENCH-EQ70-30");
      expect(r.body.snapshot.benchmark_context_id).toBe("BW-BENCH-EQ70-30");
    });

    it("unknown alias → benchmark_context_id null, raw string preserved (back-compat)", async () => {
      const r = await buildCanonicalPortfolioSnapshot({
        positions: [{ ticker: "MSFT", weight: 1 }],
        lookbackDays: 5,
        mode: "frozen",
        benchmark: "totally-unknown",
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.snapshot.benchmark).toBe("totally-unknown");
      expect(r.body.snapshot.benchmark_context_id).toBeNull();
      expect(r.body.metadata.benchmark_context_id).toBeNull();
    });
  });
});
