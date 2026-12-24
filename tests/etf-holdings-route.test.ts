/**
 * /api/data/etf/{ticker}/holdings — route behavior (DAL mocked).
 *
 * The DAL (lib/dal/funds-zarr-reader.readEtfHoldingsTopN) is exercised against
 * real GCS in integration; here we mock it to assert the route's contract:
 * 404 on unknown/empty ETF, 200 + canonical-surface JSON + headers on hit,
 * and `top` clamping.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/dal/funds-zarr-reader", () => ({
  readEtfHoldingsTopN: vi.fn(),
  tickerToBwEtfId: (t: string) => `BW-ETF-${t.trim().toUpperCase()}`,
  readEtfCurrentHoldingsFlags: async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, id === "BW-ETF-EWJ" ? false : id === "BW-ETF-ZZZZ" ? null : true])),
}));
vi.mock("@/lib/dal/symbols-batch", () => ({
  resolveSymIdsToTickers: vi.fn(),
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/data/etf/[ticker]/holdings/route";
import { readEtfHoldingsTopN } from "@/lib/dal/funds-zarr-reader";
import { resolveSymIdsToTickers } from "@/lib/dal/symbols-batch";

const mockRead = readEtfHoldingsTopN as unknown as ReturnType<typeof vi.fn>;
const mockResolve = resolveSymIdsToTickers as unknown as ReturnType<typeof vi.fn>;

function req(url: string) {
  return new NextRequest(url);
}

const SNAPSHOT = {
  portfolio_id: "BW-ETF-IVV",
  ticker: "IVV",
  source_kind: "etf" as const,
  teo_frequency: "daily" as const,
  sponsor: "ishares",
  report_date: "2025-01-10",
  availability_date: "2025-01-13",
  aum_reported: 998_000_000,
  aum_erm3: 998_000_000,
  coverage_pct: 1.0,
  n_holdings_returned: 5,
  n_total_holdings: 7,
  holdings: [
    { bw_sym_id: "BW-US5949181045", adj_mv: 250_000_000, weight: 0.2505 },
    { bw_sym_id: "BW-US0378331005", adj_mv: 220_000_000, weight: 0.2204 },
  ],
};

describe("GET /api/data/etf/:ticker/holdings", () => {
  beforeEach(() => {
    mockRead.mockReset();
    mockResolve.mockReset();
    mockResolve.mockResolvedValue(
      new Map([["BW-US5949181045", { ticker: "MSFT", name: "Microsoft Corp, Inc." }]]),
    );
  });

  it("returns 200 with the canonical surface snapshot + bitemporal headers", async () => {
    mockRead.mockResolvedValue(SNAPSHOT);
    const res = await GET(req("http://x/api/data/etf/IVV/holdings?top=5"), {
      params: Promise.resolve({ ticker: "IVV" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Data-As-Of")).toBe("2025-01-10");
    expect(res.headers.get("X-Data-Availability")).toBe("2025-01-13");
    const body = await res.json();
    expect(body.source_kind).toBe("etf");
    expect(body.teo_frequency).toBe("daily");
    expect(body.report_date).toBe("2025-01-10");
    expect(body.availability_date).toBe("2025-01-13");
    expect(body.holdings[0].bw_sym_id).toBe("BW-US5949181045");
    expect(mockRead).toHaveBeenCalledWith("IVV", 5);
  });

  it("clamps `top` to [1, 1000] and defaults to 25", async () => {
    mockRead.mockResolvedValue(SNAPSHOT);
    await GET(req("http://x/api/data/etf/IVV/holdings"), { params: Promise.resolve({ ticker: "IVV" }) });
    expect(mockRead).toHaveBeenLastCalledWith("IVV", 25);
    await GET(req("http://x/api/data/etf/IVV/holdings?top=99999"), { params: Promise.resolve({ ticker: "IVV" }) });
    expect(mockRead).toHaveBeenLastCalledWith("IVV", 1000);
    await GET(req("http://x/api/data/etf/IVV/holdings?top=0"), { params: Promise.resolve({ ticker: "IVV" }) });
    expect(mockRead).toHaveBeenLastCalledWith("IVV", 1);
  });

  it("returns 404 when the ETF has no surface zarr / no holdings", async () => {
    mockRead.mockResolvedValue(null);
    const res = await GET(req("http://x/api/data/etf/ZZZZ/holdings"), {
      params: Promise.resolve({ ticker: "ZZZZ" }),
    });
    expect(res.status).toBe(404);
  });

  it("says the ETF is known when its latest book has nothing we cover (EWJ), unlike an unknown ticker", async () => {
    mockRead.mockResolvedValue(null);
    const ewj = await GET(req("http://x/api/data/etf/ewj/holdings"), { params: Promise.resolve({ ticker: "ewj" }) });
    expect(ewj.status).toBe(404);
    const body = await ewj.json();
    expect(body.code).toBe("etf_no_current_holdings");
    expect(body.message).toMatch(/^EWJ is a known ETF/);
    const unknown = await GET(req("http://x/api/data/etf/ZZZZ/holdings"), { params: Promise.resolve({ ticker: "ZZZZ" }) });
    expect((await unknown.json()).code).toBeUndefined();
  });

  it("adds ticker and name to each holding (null when unresolved)", async () => {
    mockRead.mockResolvedValue(SNAPSHOT);
    const res = await GET(req("http://x/api/data/etf/IVV/holdings"), {
      params: Promise.resolve({ ticker: "IVV" }),
    });
    const body = await res.json();
    expect(body.holdings[0]).toMatchObject({ bw_sym_id: "BW-US5949181045", ticker: "MSFT" });
    expect(body.holdings[1].ticker).toBeNull();
    expect(body.holdings[1].name).toBeNull();
  });

  it("still returns holdings when ticker resolution fails", async () => {
    mockRead.mockResolvedValue(SNAPSHOT);
    mockResolve.mockRejectedValue(new Error("db down"));
    const res = await GET(req("http://x/api/data/etf/IVV/holdings"), {
      params: Promise.resolve({ ticker: "IVV" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.holdings).toHaveLength(2);
    expect(body.holdings[0].ticker).toBeNull();
  });

  it("returns CSV with dated filename and quoted names when format=csv", async () => {
    mockRead.mockResolvedValue(SNAPSHOT);
    const res = await GET(req("http://x/api/data/etf/IVV/holdings?format=csv"), {
      params: Promise.resolve({ ticker: "IVV" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    expect(res.headers.get("Content-Disposition")).toContain("ivv_holdings_2025-01-10.csv");
    expect(res.headers.get("X-Data-As-Of")).toBe("2025-01-10");
    const lines = (await res.text()).trim().split("\n");
    expect(lines[0]).toBe("rank,bw_sym_id,ticker,name,weight,adj_mv");
    expect(lines[1]).toBe('1,BW-US5949181045,MSFT,"Microsoft Corp, Inc.",0.2505,250000000');
    expect(lines[2]).toBe("2,BW-US0378331005,,,0.2204,220000000");
  });

  it("rejects an unknown format", async () => {
    const res = await GET(req("http://x/api/data/etf/IVV/holdings?format=xml"), {
      params: Promise.resolve({ ticker: "IVV" }),
    });
    expect(res.status).toBe(400);
    expect(mockRead).not.toHaveBeenCalled();
  });
});
