import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchBatchHistory,
  fetchLatestMetricsWithFallback,
  resolveSymbolsByTickers,
  type SecurityHistoryRow,
  type SymbolRegistryRow,
  type V3MetricKey,
} from "@/lib/dal/risk-engine-v3";
import { groupTickersBySymbol, mergePositionsBySymbol, runPortfolioRiskComputation } from "@/lib/portfolio/portfolio-risk-core";
import restrictedSourceConfig from "@/lib/restricted-source-symbols.json";

vi.mock("@/lib/dal/risk-engine-v3", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dal/risk-engine-v3")>();
  return {
    ...actual,
    fetchBatchHistory: vi.fn(),
    fetchLatestMetricsWithFallback: vi.fn(),
    resolveSymbolsByTickers: vi.fn(),
  };
});

// GOOGL is modelled through GOOG's series: both resolve to one model symbol.
const registryRow = (ticker: string, projected: boolean): SymbolRegistryRow => ({
  symbol: "FSYM_GOOG",
  ticker,
  name: "Alphabet",
  asset_type: "stock",
  sector_etf: "XLC",
  subsector_etf: "XLC",
  is_adr: false,
  is_modelled_class: !projected,
  modelled_ticker: projected ? "GOOG" : null,
  share_class: projected ? "A" : null,
  modelled_share_class: projected ? "C" : null,
});

const ER = { l3_mkt_er: 0.5, l3_sec_er: 0.2, l3_sub_er: 0.1, l3_res_er: 0.2 };

function history(symbol: string, teos: string[]): SecurityHistoryRow[] {
  return teos.flatMap((teo) =>
    Object.entries(ER).map(([metric_key, metric_value]) => ({
      symbol, teo, periodicity: "daily" as const, metric_key: metric_key as V3MetricKey, metric_value,
    })),
  );
}

describe("runPortfolioRiskComputation with two share classes on one model symbol", () => {
  beforeEach(() => {
    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(
      new Map([["GOOG", registryRow("GOOG", false)], ["GOOGL", registryRow("GOOGL", true)]]),
    );
    vi.mocked(fetchLatestMetricsWithFallback).mockResolvedValue({
      teo: "2026-01-14",
      metrics: { ...ER, vol_23d: 0.3, stock_var: 0.09 / 252, price_close: 100 },
    } as Awaited<ReturnType<typeof fetchLatestMetricsWithFallback>>);
    vi.mocked(fetchBatchHistory).mockResolvedValue(history("FSYM_GOOG", ["2026-01-13", "2026-01-14"]));
  });

  it("gives each day's history to both holdings", async () => {
    const r = await runPortfolioRiskComputation(
      [{ ticker: "GOOG", weight: 0.4 }, { ticker: "GOOGL", weight: 0.6 }],
      { timeSeries: true, years: 1, includeHedgeRatios: false, rawPriceServed: true },
    );
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(vi.mocked(fetchBatchHistory).mock.lastCall![0]).toEqual(["FSYM_GOOG"]);
    expect(r.timeSeriesData).toHaveLength(2);
    for (const day of r.timeSeriesData!) {
      expect(day.er_coverage).toBeCloseTo(1, 12);
      expect(day.market_er).toBeCloseTo(0.5, 12);
      expect(day.residual_er).toBeCloseTo(0.2, 12);
    }
  });

  const one = async (positions: { ticker: string; weight: number }[], dropped?: { ticker: string; weight: number }[]) => {
    const r = await runPortfolioRiskComputation(positions, {
      timeSeries: false,
      years: 1,
      includeHedgeRatios: false,
      rawPriceServed: true,
      droppedPositions: dropped?.map((p) => ({ ...p, reason: "dropped", error: "removed" })) as never,
    });
    if (r.status !== "ok") throw new Error(r.status);
    return r.perTicker;
  };

  it("serves the close for one stock, also when it is submitted in several lots", async () => {
    const single = await one([{ ticker: "GOOG", weight: 1 }]);
    expect(single.GOOG.price_close).toBe(100);
    expect(single.GOOG.price_withheld).toBeUndefined();
    const lots = await one([{ ticker: "GOOG", weight: 0.3 }, { ticker: "GOOG", weight: 0.7 }]);
    expect(lots.GOOG.price_close).toBe(100);
    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(
      new Map([["BRK.B", registryRow("BRK.B", false)], ["BRK-B", registryRow("BRK-B", false)]]),
    );
    const spellings = await one([{ ticker: "BRK.B", weight: 0.5 }, { ticker: "BRK-B", weight: 0.5 }]);
    expect(spellings["BRK-B"].price_close).toBe(100);
  });

  it("withholds the sibling's close on the projected class's row", async () => {
    const rows = await one([{ ticker: "GOOGL", weight: 1 }]);
    expect(rows.GOOGL).toMatchObject({ price_close: null, price_withheld: true, modelled_ticker: "GOOG" });
  });

  it("serves no close when more than one ticker is submitted, and leaves the risk figures", async () => {
    const both = await one([{ ticker: "GOOG", weight: 0.5 }, { ticker: "GOOGL", weight: 0.5 }]);
    expect(both.GOOG).toMatchObject({ price_close: null, price_withheld: true, l3_mkt_er: 0.5, vol_23d: 0.3 });
    // One of the two cannot be resolved, or was removed by the dated-book step.
    const unresolved = await one([{ ticker: "GOOG", weight: 0.5 }, { ticker: "NOSUCH", weight: 0.5 }]);
    expect(unresolved.GOOG).toMatchObject({ price_close: null, price_withheld: true });
    const dropped = await one([{ ticker: "GOOG", weight: 0.5 }], [{ ticker: "OLDCO", weight: 0.5 }]);
    expect(dropped.GOOG).toMatchObject({ price_close: null, price_withheld: true });
  });

  it("withholds every close when the caller is not served raw prices", async () => {
    const r = await runPortfolioRiskComputation(
      [{ ticker: "GOOG", weight: 0.5 }, { ticker: "GOOGL", weight: 0.5 }],
      { timeSeries: false, years: 1, includeHedgeRatios: false, rawPriceServed: false },
    );
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.perTicker.GOOG).toMatchObject({ price_close: null, price_withheld: true });
    expect(r.perTicker.GOOG.modelled_ticker).toBeUndefined();
    expect(r.perTicker.GOOGL).toMatchObject({ price_close: null, price_withheld: true, modelled_ticker: "GOOG" });
    // Derived fields are unaffected.
    expect(r.perTicker.GOOG.l3_mkt_er).toBe(0.5);
  });

  it("withholds the close of a derived-only source symbol from every caller", async () => {
    const restricted = restrictedSourceConfig.symbols[0];
    vi.mocked(resolveSymbolsByTickers).mockResolvedValue(
      new Map([["OLDCO", { ...registryRow("OLDCO", false), symbol: restricted, share_class: null, modelled_share_class: null }]]),
    );
    const r = await runPortfolioRiskComputation(
      [{ ticker: "OLDCO", weight: 1 }],
      { timeSeries: false, years: 1, includeHedgeRatios: false, rawPriceServed: true },
    );
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.perTicker.OLDCO).toMatchObject({ price_close: null, price_withheld: true });
  });

  it("reads the shared symbol's latest metrics once for both classes", async () => {
    vi.mocked(fetchLatestMetricsWithFallback).mockClear();
    await runPortfolioRiskComputation(
      [{ ticker: "GOOG", weight: 0.5 }, { ticker: "GOOGL", weight: 0.5 }],
      { timeSeries: false, years: 1, includeHedgeRatios: false, rawPriceServed: true },
    );
    expect(fetchLatestMetricsWithFallback).toHaveBeenCalledTimes(1);
  });
});

describe("groupTickersBySymbol", () => {
  it("keeps every ticker on a shared symbol, in order, and skips unresolved ones", () => {
    const sym: Record<string, string | undefined> = { GOOG: "S1", GOOGL: "S1", MSFT: "S2" };
    const out = groupTickersBySymbol(["GOOG", "MSFT", "GOOGL", "XYZ"], (t) => sym[t]);
    expect([...out.entries()]).toEqual([["S1", ["GOOG", "GOOGL"]], ["S2", ["MSFT"]]]);
  });
});

describe("mergePositionsBySymbol", () => {
  it("sums weights on a shared symbol into the first ticker and passes unresolved keys through", () => {
    const sym: Record<string, string | undefined> = { GOOG: "S1", GOOGL: "S1", MSFT: "S2" };
    const out = mergePositionsBySymbol(
      [{ ticker: "GOOGL", weight: 0.3 }, { ticker: "MSFT", weight: 0.2 }, { ticker: "GOOG", weight: 0.1 }, { ticker: ":XYZ", weight: 0.4 }],
      (t) => sym[t],
    );
    expect(out).toEqual([
      { ticker: "GOOGL", weight: expect.closeTo(0.4, 12) },
      { ticker: "MSFT", weight: 0.2 },
      { ticker: ":XYZ", weight: 0.4 },
    ]);
  });
});
