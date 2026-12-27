import { describe, expect, it } from "vitest";
import {
  buildActualHistory,
  coverageHysteresis,
  parseActualHistoryWindow,
  parseLagBasis,
  type DailyReturnsCube,
} from "@/lib/portfolio/actual-history";

function cube(n: number, over: Partial<DailyReturnsCube> = {}): DailyReturnsCube {
  const teo = Array.from({ length: n }, (_, i) => `2020-01-${String(i + 1).padStart(2, "0")}`);
  const fill = (v: number | null) => Array.from({ length: n }, () => v);
  return {
    teo,
    gross_return: fill(0.01),
    l1_market: fill(0.006),
    l2_sector: fill(0.001),
    l3_subsector: fill(0.001),
    l3_residual: fill(0.002),
    style_return: null,
    weight_coverage: fill(1),
    mapping_coverage: fill(1),
    holding_report_date: teo.map(() => "2019-12-31"),
    ...over,
  };
}

describe("coverageHysteresis", () => {
  it("enters at 50%, holds in the band, exits below 10% or with no book", () => {
    expect(coverageHysteresis([0.3, 0.5, 0.3, 0.09, 0.3, 0.6, null, 0.6])).toEqual([
      false, true, true, false, false, true, false, true,
    ]);
  });
});

describe("buildActualHistory — filer", () => {
  it("starts at the first session with at least 50% of the book covered", () => {
    // mapping 0.8 × priced 0.5 = 0.40 (out), then 0.8 × 0.7 = 0.56 (in)
    const c = cube(5, {
      weight_coverage: [0.5, 0.5, 0.7, 0.7, 0.7],
      mapping_coverage: [0.8, 0.8, 0.8, 0.8, 0.8],
    });
    const h = buildActualHistory("filer", c)!;
    expect(h.history_kind).toBe("actual");
    expect(h.time_basis).toBe("period_of_report");
    expect(h.first_reliable_date).toBe("2020-01-03");
    expect(h.series.teo).toEqual(["2020-01-03", "2020-01-04", "2020-01-05"]);
    expect(h.series.coverage[0]).toBeCloseTo(0.56);
    expect(h.series.residual[0]).toBeCloseTo(0.002);
    expect(h.series.book_report_date?.[0]).toBe("2019-12-31");
  });

  it("nulls sessions below the exit threshold after the start and counts them", () => {
    const c = cube(4, { weight_coverage: [1, 0.05, 0.3, 0.9] });
    const h = buildActualHistory("filer", c)!;
    expect(h.series.gross).toEqual([0.01, null, null, 0.01]);
    expect(h.n_gap_periods).toBe(2);
  });

  it("returns null when no session clears the rule", () => {
    expect(buildActualHistory("filer", cube(3, { weight_coverage: [0.2, 0.3, 0.4] }))).toBeNull();
  });

  it("the window trims output without moving first_reliable_date", () => {
    const h = buildActualHistory("filer", cube(5), { startDate: "2020-01-03", endDate: "2020-01-04" })!;
    expect(h.first_reliable_date).toBe("2020-01-01");
    expect(h.series.teo).toEqual(["2020-01-03", "2020-01-04"]);
  });
});

describe("buildActualHistory — fund", () => {
  it("adds style into residual and uses the store's blanking as the mask", () => {
    const c = cube(4, {
      gross_return: [null, 0.01, 0.01, 0.01],
      l3_residual: [null, 0.0015, 0.0015, 0.0015],
      style_return: [null, 0.0005, 0.0005, 0.0005],
      weight_coverage: [0, 0.2, 0.9, 0.9],
      mapping_coverage: null,
      holding_report_date: null,
    });
    const h = buildActualHistory("fund", c)!;
    // Low priced share does not drop a session the fund mask kept.
    expect(h.first_reliable_date).toBe("2020-01-02");
    expect(h.series.residual[0]).toBeCloseTo(0.002);
    expect(h.series.book_report_date).toBeUndefined();
    const i = 0;
    const sum = h.series.market[i]! + h.series.sector[i]! + h.series.subsector[i]! + h.series.residual[i]!;
    expect(sum).toBeCloseTo(h.series.gross[i]!);
  });
});

describe("buildActualHistory — withheld sessions at the end", () => {
  const c = cube(4, { gross_return: [0.01, 0.01, null, null], withheld: [false, false, true, true] });

  it("shows and counts them on the filing clock", () => {
    const h = buildActualHistory("fund", c, {}, "available_at")!;
    expect(h).toMatchObject({ end_date: c.teo[3], n_periods: 4, n_withheld_periods: 2 });
    expect(h.series.gross.slice(1)).toEqual([0.01, null, null]);
  });

  it("leaves the default clock as it was", () => {
    expect(buildActualHistory("fund", c)).toMatchObject({ end_date: c.teo[1], n_periods: 2, n_withheld_periods: 0 });
  });
});

describe("buildActualHistory — fund, available_at clock", () => {
  // AGTHX (BW-FUND-S000009228) available_at column, ds_fund_returns_daily.zarr schema 4.1, 2026-12-10:
  // 2022-05-02 last session of the 2021-11-30 book, 2022-05-03 no book in force, 2022-05-20 the 2022-02-28 book.
  const agthx: DailyReturnsCube = {
    teo: ["2022-05-02", "2022-05-03", "2022-05-20"],
    gross_return: [0.0176713280379772, null, -0.0051620630547404],
    l1_market: [0.0078434664756059, null, 0.0005776390316896],
    l2_sector: [0.0071874004788696, null, -0.0041232081130146],
    l3_subsector: [0.0009150152909569, null, 0.001541222911328],
    l3_residual: [-0.0013469632249325, null, -0.0021596963051706],
    style_return: [0.0030724077951163, null, -0.0009980207541957],
    weight_coverage: [0.9552543759346008, 0, 0.960180163383484],
    mapping_coverage: null,
    holding_report_date: null,
    model: {
      store_schema_version: "4.1",
      cascade_basis: "l3_v4_style_split",
      erm3_source_as_of: "2026-11-13T21:06:37.562342-08:00",
      holdings_through: "2026-08-31",
      weighting: "drift",
      unpriced: "renormalize",
    },
  };

  it("labels the clock, splits residual into style and stock_specific, and keeps a no-book session null", () => {
    const h = buildActualHistory("fund", agthx, {}, "available_at")!;
    expect(h.lag_basis).toBe("available_at");
    expect(h.time_basis).toBe("filing_available");
    expect(h.n_gap_periods).toBe(1);
    expect(h.series.gross[1]).toBeNull();
    expect(h.series.residual[1]).toBeNull();
    expect(h.series.style![1]).toBeNull();
    expect(h.series.coverage[1]).toBe(0);
    expect(h.return_identity).toBe("gross = market + sector + subsector + residual; residual = style + stock_specific");
    expect(h.model?.store_schema_version).toBe("4.1");
    for (const i of [0, 2]) {
      const s = h.series;
      expect(s.style![i]! + s.stock_specific![i]!).toBeCloseTo(s.residual[i]!, 12);
      expect(s.market[i]! + s.sector[i]! + s.subsector[i]! + s.residual[i]!).toBeCloseTo(s.gross[i]!, 8);
    }
  });

  it("defaults to the report_date clock", () => {
    const h = buildActualHistory("fund", agthx)!;
    expect(h.lag_basis).toBe("report_date");
    expect(h.time_basis).toBe("period_of_report");
  });
});

describe("parseLagBasis", () => {
  it("defaults to report_date, accepts available_date for available_at, rejects others", () => {
    expect(parseLagBasis(new URLSearchParams(""))).toEqual({ ok: true, lagBasis: "report_date" });
    expect(parseLagBasis(new URLSearchParams("lag_basis=available_at"))).toEqual({ ok: true, lagBasis: "available_at" });
    expect(parseLagBasis(new URLSearchParams("lag_basis=available_date"))).toEqual({ ok: true, lagBasis: "available_at" });
    expect(parseLagBasis(new URLSearchParams("lag_basis=filing_date")).ok).toBe(false);
  });
});

describe("parseActualHistoryWindow", () => {
  it("rejects malformed and inverted windows", () => {
    expect(parseActualHistoryWindow(new URLSearchParams("start_date=2020-1-1")).ok).toBe(false);
    expect(parseActualHistoryWindow(new URLSearchParams("start_date=2021-01-01&end_date=2020-01-01")).ok).toBe(false);
    expect(parseActualHistoryWindow(new URLSearchParams("start_date=2020-01-01")).ok).toBe(true);
  });
});
