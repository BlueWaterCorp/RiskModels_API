/**
 * /api/data/etf/{ticker}/portfolio + /api/data/benchmark/{id}/portfolio — route behavior (DAL mocked).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Partial mock: keep the real pure helpers (tickerToBwEtfId, resolveBenchmarkId)
// the routes import, replace only the GCS-reading function.
vi.mock("@/lib/dal/funds-zarr-reader", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    readSurfacePortfolioSeries: vi.fn(),
    // Published flags of 2026-12-21: EWJ holds nothing on its last date. null = no store, or it could not be read.
    readEtfCurrentHoldingsFlags: async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, id === "BW-ETF-EWJ" ? false : id === "BW-ETF-IWM" ? true : null])),
  };
});

import { NextRequest } from "next/server";
import { GET as getEtfPortfolio } from "@/app/api/data/etf/[ticker]/portfolio/route";
import { GET as getBenchmarkPortfolio } from "@/app/api/data/benchmark/[id]/portfolio/route";
import { readSurfacePortfolioSeries } from "@/lib/dal/funds-zarr-reader";

const mockSeries = readSurfacePortfolioSeries as unknown as ReturnType<typeof vi.fn>;
const req = (u: string) => new NextRequest(u);

const SERIES = {
  portfolio_id: "BW-ETF-IWM",
  source_kind: "etf",
  weight_basis: "latest_holdings_constant",
  teo_frequency: "monthly",
  variance_shares: { market: 0.79, sector: 0.04, subsector: 0.03, residual: 0.143 },
  n_rows: 2,
  rows: [
    { teo: "2026-03-31", portfolio_gross_return: 0.01, portfolio_market_return: 0.009, portfolio_sector_return: 0.0005, portfolio_subsector_return: 0.0003, portfolio_idiosyncratic_return: 0.0002, identity_residual: 0, weight_sum: 0.95, n_holdings_active: 1800, effective_n: 250, top10_weight_sum: 0.06 },
    { teo: "2026-04-30", portfolio_gross_return: -0.02, portfolio_market_return: -0.018, portfolio_sector_return: -0.001, portfolio_subsector_return: -0.0005, portfolio_idiosyncratic_return: -0.0005, identity_residual: 0, weight_sum: 0.95, n_holdings_active: 1800, effective_n: 250, top10_weight_sum: 0.06 },
  ],
};

describe("GET /api/data/etf/:ticker/portfolio", () => {
  beforeEach(() => mockSeries.mockReset());

  it("200 + series + weight_basis + variance_shares + header", async () => {
    mockSeries.mockResolvedValue(SERIES);
    const res = await getEtfPortfolio(req("http://x/api/data/etf/IWM/portfolio"), { params: Promise.resolve({ ticker: "IWM" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Data-As-Of")).toBe("2026-04-30");
    const body = await res.json();
    expect(body.ticker).toBe("IWM");
    expect(body.source_kind).toBe("etf");
    expect(body.weight_basis).toBe("latest_holdings_constant");
    expect(body.variance_shares.market).toBe(0.79);
    expect(body.n_rows).toBe(2);
    expect(body.n_months_withheld).toBe(0);
    expect(body.rows[1].portfolio_gross_return).toBe(-0.02);
    expect(mockSeries).toHaveBeenCalledWith("BW-ETF-IWM");
  });

  it("filters by start_date/end_date; 404 when no month is in range; 400 on a bad date", async () => {
    mockSeries.mockResolvedValue(SERIES);
    const get = (q: string) => getEtfPortfolio(req(`http://x/api/data/etf/IWM/portfolio?${q}`), { params: Promise.resolve({ ticker: "IWM" }) });
    const april = await (await get("start_date=2026-04-01&end_date=2026-04-30")).json();
    expect(april.rows.map((r: { teo: string }) => r.teo)).toEqual(["2026-04-30"]);
    expect(april.n_rows).toBe(1);
    expect(april.variance_shares.market).toBe(0.79);
    expect((await get("start_date=2027-01-01")).status).toBe(404);
    const res = await getEtfPortfolio(req("http://x/api/data/etf/IWM/portfolio?start_date=jan"), { params: Promise.resolve({ ticker: "IWM" }) });
    expect(res.status).toBe(400);
  });

  it("does not serve the old series of an ETF with no covered holdings, whatever dates are asked", async () => {
    mockSeries.mockResolvedValue({ ...SERIES, portfolio_id: "BW-ETF-EWJ" });
    for (const q of ["", "?start_date=2018-01-01&end_date=2019-01-31"]) {
      const res = await getEtfPortfolio(req(`http://x/api/data/etf/EWJ/portfolio${q}`), { params: Promise.resolve({ ticker: "EWJ" }) });
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("etf_no_current_holdings");
    }
    expect(mockSeries).not.toHaveBeenCalled();
  });

  it("answers 503, not an unchecked series, when the latest book cannot be read", async () => {
    mockSeries.mockResolvedValue({ ...SERIES, portfolio_id: "BW-ETF-SPY" });
    const res = await getEtfPortfolio(req("http://x/api/data/etf/SPY/portfolio"), { params: Promise.resolve({ ticker: "SPY" }) });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
  });

  it("blanks months resting on 3 or fewer holdings and dates the answer by the last return (EWH)", async () => {
    const [a, b] = SERIES.rows;
    mockSeries.mockResolvedValue({
      ...SERIES,
      n_rows: 4,
      rows: [
        { ...a!, teo: "2018-12-31", n_holdings_active: 4 },
        { ...b!, teo: "2022-10-31", n_holdings_active: 3 },
        { ...a!, teo: "2022-11-30", portfolio_gross_return: 0.816, n_holdings_active: 1 },
        { ...a!, teo: "2026-11-30", portfolio_gross_return: null, portfolio_style_return: 0.004, n_holdings_active: 0 },
      ],
    });
    const res = await getEtfPortfolio(req("http://x/api/data/etf/IWM/portfolio"), { params: Promise.resolve({ ticker: "IWM" }) });
    const body = await res.json();
    expect(body.rows.map((r: { portfolio_gross_return: number | null }) => r.portfolio_gross_return)).toEqual([0.01, null, null, null]);
    expect(body.rows[2]).toMatchObject({ teo: "2022-11-30", n_holdings_active: 1, portfolio_market_return: null, identity_residual: null });
    for (const k of ["market", "sector", "subsector", "style", "idiosyncratic"]) {
      expect(body.rows[3][`portfolio_${k}_return`] ?? null).toBeNull();
    }
    expect(body.n_rows).toBe(4);
    expect(body.n_months_withheld).toBe(2);
    expect(body.variance_shares).toBeNull();
    expect(res.headers.get("X-Data-As-Of")).toBe("2018-12-31");

    // A range without a thin month still cannot give shares measured over the thin ones.
    const early = await (
      await getEtfPortfolio(req("http://x/api/data/etf/IWM/portfolio?end_date=2018-12-31"), { params: Promise.resolve({ ticker: "IWM" }) })
    ).json();
    expect(early.n_rows).toBe(1);
    expect(early.n_months_withheld).toBe(0);
    expect(early.variance_shares).toBeNull();
  });

  it("404 when the ETF has no portfolio decomposition", async () => {
    mockSeries.mockResolvedValue(null);
    const res = await getEtfPortfolio(req("http://x/api/data/etf/ZZZ/portfolio"), { params: Promise.resolve({ ticker: "ZZZ" }) });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/data/benchmark/:id/portfolio", () => {
  beforeEach(() => mockSeries.mockReset());

  it("200 + series on a hit (alias accepted)", async () => {
    mockSeries.mockResolvedValue({ ...SERIES, portfolio_id: "BW-BENCH-SPY", source_kind: "benchmark" });
    const res = await getBenchmarkPortfolio(req("http://x/api/data/benchmark/SPY/portfolio"), { params: Promise.resolve({ id: "SPY" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.benchmark_context_id).toBe("BW-BENCH-SPY");
    expect(body.source_kind).toBe("benchmark");
    expect(mockSeries).toHaveBeenCalledWith("BW-BENCH-SPY", { startDate: undefined, endDate: undefined });
  });

  it("404 when the benchmark id/alias is unknown", async () => {
    const res = await getBenchmarkPortfolio(req("http://x/api/data/benchmark/NOPE/portfolio"), { params: Promise.resolve({ id: "NOPE" }) });
    expect(res.status).toBe(404);
    expect(mockSeries).not.toHaveBeenCalled();
  });

  it("404 when the benchmark resolves but has no decomposition", async () => {
    mockSeries.mockResolvedValue(null);
    const res = await getBenchmarkPortfolio(req("http://x/api/data/benchmark/BW-BENCH-SPY/portfolio"), { params: Promise.resolve({ id: "BW-BENCH-SPY" }) });
    expect(res.status).toBe(404);
  });
});
