import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, type NextResponse } from "next/server";

vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling: <T extends (...args: unknown[]) => unknown>(handler: T) => handler,
}));

vi.mock("@/lib/dal/fundamentals-zarr-reader", async (importOriginal) => {
  // Keep the real pure exports (accessors, types); mock only the GCS entry points.
  const actual = await importOriginal<typeof import("@/lib/dal/fundamentals-zarr-reader")>();
  return {
    ...actual,
    getFundamentalsForTicker: vi.fn(),
    getFundamentalsSensitivityGrid: vi.fn(),
    fundamentalsStoreHas: vi.fn(),
    fundamentalsStoreTicker: vi.fn(),
  };
});

vi.mock("@/lib/dal/risk-engine-v3", () => ({
  resolveSymbolByTicker: vi.fn(),
  fetchLatestMetricsWithFallback: vi.fn(),
}));

vi.mock("@/lib/dal/risk-metadata", () => ({
  getRiskMetadata: vi.fn(),
}));

import {
  fundamentalsStoreHas,
  fundamentalsStoreTicker,
  getFundamentalsForTicker,
  getFundamentalsSensitivityGrid,
} from "@/lib/dal/fundamentals-zarr-reader";
import {
  fetchLatestMetricsWithFallback,
  resolveSymbolByTicker,
} from "@/lib/dal/risk-engine-v3";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import {
  FUNDAMENTALS_HELD_BACK_FIELDS,
  FUNDAMENTALS_ROW_ALLOWED_FIELDS,
} from "@/lib/api/fundamentals-contract";
import type { BillingContext } from "@/lib/agent/billing-middleware";
import { GET as wrappedGET } from "@/app/api/fundamentals/[ticker]/route";

const fundamentalsGET = wrappedGET as unknown as (
  req: NextRequest,
  ctx: BillingContext,
) => Promise<NextResponse>;

const fakeContext: BillingContext = {
  userId: "test-user",
  requestId: "test-req",
  capabilityId: "fundamentals",
  costUsd: 0.005,
  startTime: Date.now(),
  rawFieldsPermitted: true,
};

const METADATA = {
  model_version: "v3-test",
  data_as_of: "2026-07-03",
  factor_set_id: "SPY_uni_mc_3000",
  universe_size: 3000,
  wiki_uri: "https://example.test/wiki",
  factors: ["SPY"],
};

function req(path: string): NextRequest {
  return new NextRequest(new Request(`http://localhost${path}`));
}

const CLEAN_ROW = {
  period_end_date: "2025-09-30",
  filed_date: "2025-10-31",
  filed_date_source: "exact" as const,
  gross_margin: null,
  operating_margin: null,
  roe_ttm: 1.6,
  roa_ttm: 0.33,
  leverage_ratio: 1.27,
  fcf_margin: 0.26,
  payout_ratio: 0.15,
  retention_ratio: 0.85,
  buyback_ratio: 0.8,
  total_payout_ratio: 0.95,
  sustainable_growth: 1.36,
  equity_bridge_residual: null,
  equity_bridge_inputs: [],
  beta_market: 1.2,
  beta_sector: -0.2,
  beta_subsector: -0.1,
  beta_source: "in-universe" as const,
  rf_rate: null,
  cost_of_equity: null,
  cost_of_debt: null,
  cost_of_debt_imputed: null,
  cost_of_debt_imputation: {
    status: "unavailable" as const,
    method: "rf_10y_plus_treasury_hqm_10y_spread" as const,
    risk_free_rate: null,
    credit_spread: null,
    hqm_spot_rate: null,
    hqm_observation_date: null,
    corporate_series: "HQMCB10YR" as const,
    treasury_series: "GS10" as const,
    rating_scope: "A/AA/AAA high-quality market; not issuer-specific" as const,
  },
  wacc: null,
  wacc_imputed: null,
  economic_profit: null,
  sec_facts: {},
};

beforeEach(() => {
  vi.mocked(getFundamentalsForTicker).mockReset();
  vi.mocked(getFundamentalsSensitivityGrid).mockReset();
  vi.mocked(fundamentalsStoreHas).mockReset();
  vi.mocked(fundamentalsStoreHas).mockResolvedValue(false);
  vi.mocked(fundamentalsStoreTicker).mockReset();
  vi.mocked(fundamentalsStoreTicker).mockResolvedValue(null);
  vi.mocked(resolveSymbolByTicker).mockReset();
  vi.mocked(fetchLatestMetricsWithFallback).mockReset();
  vi.mocked(getRiskMetadata).mockReset();
  vi.mocked(getRiskMetadata).mockResolvedValue(METADATA as never);
  vi.mocked(resolveSymbolByTicker).mockResolvedValue(null);
});

describe("GET /api/fundamentals/[ticker]", () => {
  it("returns 200 with sanitized rows, disclosures, and parameter echo", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({
      ticker: "AAPL",
      rows: [CLEAN_ROW],
    });

    const res = await fundamentalsGET(
      req("/api/fundamentals/AAPL?as_of=2026-03-31&periods=4&erp=0.06&tax_rate=0.25"),
      fakeContext,
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.ticker).toBe("AAPL");
    expect(body.as_of).toBe("2026-03-31");
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].period_end_date).toBe("2025-09-30");
    expect(body.rows[0].roe_ttm).toBe(1.6);
    expect(body.rows[0].cost_of_debt_imputed).toBeNull();
    expect(body.rows[0].cost_of_debt_imputation.status).toBe("unavailable");

    // Reader receives the parsed params (PIT + cost-of-capital knobs).
    expect(getFundamentalsForTicker).toHaveBeenCalledWith("AAPL", {
      asOf: "2026-03-31",
      periods: 4,
      erp: 0.06,
      taxRate: 0.25,
      rfTenor: "10y",
    });

    // Disclosures: realized-only statement, coverage note, valuation-beta
    // caveat, and the parameter echo.
    expect(body.disclosures.realized_historical_only).toMatch(/realized historical/i);
    expect(body.disclosures.coverage).toMatch(/2009/);
    expect(body.disclosures.valuation_beta_cost_of_equity).toMatch(/valuation/i);
    expect(body.disclosures.parameters.erp).toBe(0.06);
    expect(body.disclosures.parameters.tax_rate).toBe(0.25);
    expect(body.disclosures.parameters.as_of).toBe("2026-03-31");
  });

  it("ALLOWLIST FAILSAFE: raw vendor fields never appear in a response row, even if the reader leaks them", async () => {
    const leakyRow: Record<string, unknown> = { ...CLEAN_ROW };
    for (const f of FUNDAMENTALS_HELD_BACK_FIELDS) {
      leakyRow[f] = 94_800_000_000; // simulated raw line item leak
    }
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({
      ticker: "AAPL",
      rows: [leakyRow as never],
    });

    const res = await fundamentalsGET(req("/api/fundamentals/AAPL"), fakeContext);
    expect(res.status).toBe(200);
    const body = await res.json();
    const allowed = new Set<string>(FUNDAMENTALS_ROW_ALLOWED_FIELDS);
    for (const row of body.rows) {
      for (const key of Object.keys(row)) {
        expect(allowed.has(key), `non-allowlisted key "${key}" reached the wire`).toBe(true);
      }
      for (const f of FUNDAMENTALS_HELD_BACK_FIELDS) {
        expect(f in row, `held-back field "${f}" reached the wire`).toBe(false);
      }
    }
    // Also assert the raw payload text never contains a held-back key.
    const text = JSON.stringify(body.rows);
    expect(text).not.toContain('"revenue"');
    expect(text).not.toContain('"net_income"');
    expect(text).not.toContain('"eps_actual"');
  });

  it("defaults: as_of=today, periods=8, erp=0.05, tax_rate=0.21", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({ ticker: "AAPL", rows: [] });
    const res = await fundamentalsGET(req("/api/fundamentals/aapl"), fakeContext);
    expect(res.status).toBe(200);
    const today = new Date().toISOString().slice(0, 10);
    expect(getFundamentalsForTicker).toHaveBeenCalledWith("AAPL", {
      asOf: today,
      periods: 8,
      erp: 0.05,
      taxRate: 0.21,
      rfTenor: "10y",
    });
  });

  it("404 when the ticker is not in the fundamentals panel", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue(null);
    const res = await fundamentalsGET(req("/api/fundamentals/NOPE"), fakeContext);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Symbol not found");
  });

  it("400 on out-of-range periods (anti-scrape cap at 40) and malformed params", async () => {
    const tooMany = await fundamentalsGET(
      req("/api/fundamentals/AAPL?periods=200"),
      fakeContext,
    );
    expect(tooMany.status).toBe(400);
    expect(getFundamentalsForTicker).not.toHaveBeenCalled();

    const badDate = await fundamentalsGET(
      req("/api/fundamentals/AAPL?as_of=notadate"),
      fakeContext,
    );
    expect(badDate.status).toBe(400);

    const badTicker = await fundamentalsGET(
      req("/api/fundamentals/WAYTOOLONGTICKER"),
      fakeContext,
    );
    expect(badTicker.status).toBe(400);
  });

  it("market_cap is a best-effort current snapshot and failures never break the response", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({
      ticker: "AAPL",
      rows: [CLEAN_ROW],
    });
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({
      symbol: "BW-FIGI-X",
      ticker: "AAPL",
    } as never);
    vi.mocked(fetchLatestMetricsWithFallback).mockResolvedValue({
      teo: "2026-07-03",
      metrics: { market_cap: 3_500_000_000_000 },
    });

    const ok = await fundamentalsGET(req("/api/fundamentals/AAPL"), fakeContext);
    const okBody = await ok.json();
    expect(okBody.market_cap.value).toBe(3_500_000_000_000);
    expect(okBody.market_cap.basis).toBe("current_snapshot");

    vi.mocked(fetchLatestMetricsWithFallback).mockRejectedValue(new Error("supabase down"));
    const degraded = await fundamentalsGET(req("/api/fundamentals/AAPL"), fakeContext);
    expect(degraded.status).toBe(200);
    const degradedBody = await degraded.json();
    expect(degradedBody.market_cap.value).toBeNull();
  });

  it("sensitivity_grid is omitted by default and included only when grid=true", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({ ticker: "AAPL", rows: [CLEAN_ROW] });

    const withoutGrid = await fundamentalsGET(req("/api/fundamentals/AAPL"), fakeContext);
    const withoutGridBody = await withoutGrid.json();
    expect(withoutGridBody).not.toHaveProperty("sensitivity_grid");
    expect(getFundamentalsSensitivityGrid).not.toHaveBeenCalled();

    vi.mocked(getFundamentalsSensitivityGrid).mockResolvedValue({
      period_end_date: "2025-09-30",
      filed_date: "2025-10-31",
      erp_values: [0.03, 0.04, 0.05, 0.06, 0.07],
      rf_tenor_values: ["3m", "1y", "2y", "5y", "10y", "30y"],
      tax_rate: 0.21,
      cost_of_debt_imputed: 0.055,
      cost_of_debt_imputation: {
        ...CLEAN_ROW.cost_of_debt_imputation,
        status: "used",
        risk_free_rate: 0.04,
        credit_spread: 0.015,
        hqm_spot_rate: 0.055,
        hqm_observation_date: "2025-08-01",
      },
      cells: [[{ cost_of_equity: 0.09, wacc: null, wacc_imputed: 0.081, economic_profit: 1 }]],
    });
    const withGrid = await fundamentalsGET(
      req("/api/fundamentals/AAPL?grid=true&erp_grid=0.04,0.06&rf_tenor_grid=1y,10y"),
      fakeContext,
    );
    expect(withGrid.status).toBe(200);
    const withGridBody = await withGrid.json();
    expect(withGridBody.sensitivity_grid.period_end_date).toBe("2025-09-30");
    expect(withGridBody.sensitivity_grid.cost_of_debt_imputed).toBe(0.055);
    expect(withGridBody.sensitivity_grid.cost_of_debt_imputation.status).toBe("used");
    expect(withGridBody.sensitivity_grid.cells[0][0].wacc_imputed).toBe(0.081);
    expect(getFundamentalsSensitivityGrid).toHaveBeenCalledWith("AAPL", {
      asOf: expect.any(String),
      erpGrid: [0.04, 0.06],
      rfTenorGrid: ["1y", "10y"],
      taxRate: 0.21,
    });
  });

  it("serves JSON only — no CSV/bulk export even when a format param is passed", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({
      ticker: "AAPL",
      rows: [CLEAN_ROW],
    });
    const res = await fundamentalsGET(
      req("/api/fundamentals/AAPL?format=csv"),
      fakeContext,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    // Billed per-call surface: response must not be publicly cacheable.
    expect(res.headers.get("Cache-Control")).toContain("private");
  });

  // RMAPI-54: GOOGL is not in the store; the registry answers it with GOOG.
  const GOOG_ID = "BW-BBG009S3NB30";
  function onlyGoogInStore() {
    vi.mocked(getFundamentalsForTicker).mockImplementation(async (t: string) =>
      t === GOOG_ID || t === "GOOG"
        ? {
            ticker: t,
            rows: [
              {
                ...CLEAN_ROW,
                sec_facts: Object.fromEntries(
                  ["eps_basic", "eps_diluted", "shares_outstanding_sec", "revenue"].map((k) => [
                    k,
                    { value: 1, source: "us_gaap" },
                  ]),
                ),
              } as never,
            ],
          }
        : null,
    );
    vi.mocked(fetchLatestMetricsWithFallback).mockResolvedValue({
      teo: "2026-12-18",
      metrics: { market_cap: 3_425_231_175_680 },
    } as never);
  }

  it("share-class sibling: GOOGL is answered with GOOG, disclosed, without class-specific values", async () => {
    onlyGoogInStore();
    vi.mocked(getFundamentalsSensitivityGrid).mockImplementation(async (t: string) =>
      t === GOOG_ID ? ({ period_end_date: "2025-09-30", cells: [] } as never) : null,
    );
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({
      symbol: GOOG_ID,
      ticker: "GOOGL",
      modelled_ticker: "GOOG",
      is_modelled_class: false,
      resolved_via: "share_class_sibling",
    } as never);

    const res = await fundamentalsGET(req("/api/fundamentals/GOOGL?grid=true"), fakeContext);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Ticker-Holder-Ticker")).toBe("GOOG");
    const body = await res.json();
    expect(body).toMatchObject({
      ticker: "GOOGL",
      requested_ticker: "GOOGL",
      modelled_ticker: "GOOG",
      resolved_via: "share_class_sibling",
      price_withheld: true,
      answered_by: { ticker: "GOOG" },
    });
    expect(body.market_cap.value).toBeNull();
    expect(body.rows).toHaveLength(1);
    expect(Object.keys(body.rows[0].sec_facts)).toEqual(["revenue"]);
    expect(body.sensitivity_grid.period_end_date).toBe("2025-09-30");
    // The internal id is a lookup key only.
    expect(JSON.stringify(body)).not.toContain(GOOG_ID);
  });

  const SIBLING = {
    symbol: "BW-SIBLING",
    ticker: "BRK.A",
    modelled_ticker: "BRK-B",
    resolved_via: "share_class_sibling",
  };

  it("BRK.A reads the store's BRK-A before any sibling, with no disclosure", async () => {
    vi.mocked(getFundamentalsForTicker).mockImplementation(async (t: string) =>
      t === "BRK-A" || t === "BW-SIBLING" ? { ticker: t, rows: [CLEAN_ROW as never] } : null,
    );
    vi.mocked(resolveSymbolByTicker).mockResolvedValue(SIBLING as never);
    const res = await fundamentalsGET(req("/api/fundamentals/BRK.A"), fakeContext);
    expect(res.status).toBe(200);
    expect(vi.mocked(getFundamentalsForTicker).mock.calls.map((c) => c[0])).toEqual([
      "BRK.A",
      "BRK-A",
    ]);
    const body = await res.json();
    expect(body.ticker).toBe("BRK.A");
    expect(body).not.toHaveProperty("resolved_via");
    expect(body).not.toHaveProperty("price_withheld");
    expect(res.headers.get("X-Ticker-Resolved-Via")).toBeNull();
  });

  it("a failed read is a miss, never the sibling's data", async () => {
    onlyGoogInStore();
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({
      symbol: GOOG_ID,
      ticker: "GOOGL",
      modelled_ticker: "GOOG",
      resolved_via: "share_class_sibling",
    } as never);
    for (const has of [true, null]) {
      vi.mocked(fundamentalsStoreHas).mockResolvedValue(has);
      const res = await fundamentalsGET(req("/api/fundamentals/GOOGL"), fakeContext);
      expect(res.status).toBe(404);
    }
    expect(vi.mocked(getFundamentalsForTicker).mock.calls.every((c) => c[0] === "GOOGL")).toBe(true);
  });

  it("BRK.A and BRK-A get the same market cap and the same sibling answer", async () => {
    vi.mocked(getFundamentalsForTicker).mockImplementation(async (t: string) =>
      t === "BRK-A" ? { ticker: t, rows: [CLEAN_ROW as never] } : null,
    );
    vi.mocked(resolveSymbolByTicker).mockImplementation(
      async (t: string) => (t === "BRK-A" ? { symbol: "BW-A", ticker: t } : SIBLING) as never,
    );
    vi.mocked(fetchLatestMetricsWithFallback).mockResolvedValue({
      teo: "2026-12-18",
      metrics: { market_cap: 700 },
    } as never);
    for (const t of ["BRK.A", "BRK-A"]) {
      const body = await (await fundamentalsGET(req(`/api/fundamentals/${t}`), fakeContext)).json();
      expect(body.ticker).toBe(t);
      expect(body.market_cap.value).toBe(700);
    }

    // Only the sibling is stored: both spellings reach it, each under its own label.
    vi.mocked(getFundamentalsForTicker).mockImplementation(async (t: string) =>
      t === "BW-SIBLING" ? { ticker: t, rows: [CLEAN_ROW as never] } : null,
    );
    vi.mocked(resolveSymbolByTicker).mockImplementation(
      async (t: string) => (t === "BRK-A" ? { ...SIBLING, ticker: t } : null) as never,
    );
    for (const t of ["BRK.A", "BRK-A"]) {
      const body = await (await fundamentalsGET(req(`/api/fundamentals/${t}`), fakeContext)).json();
      expect(body).toMatchObject({ requested_ticker: t, resolved_via: "share_class_sibling" });
    }
  });

  it("a delisted sibling, or a store republished with the ticker, stays 404", async () => {
    onlyGoogInStore();
    const sibling = { ...SIBLING, symbol: GOOG_ID, ticker: "GOOGL", modelled_ticker: "GOOG" };
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({ ...sibling, sibling_delisted: true } as never);
    expect((await fundamentalsGET(req("/api/fundamentals/GOOGL"), fakeContext)).status).toBe(404);

    vi.mocked(resolveSymbolByTicker).mockResolvedValue(sibling as never);
    vi.mocked(fundamentalsStoreHas).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await fundamentalsGET(req("/api/fundamentals/GOOGL"), fakeContext)).status).toBe(404);
  });

  // Former Meta registry answer, used to exercise fallback metadata.
  const FB = {
    symbol: "BW-BBG000MM2P62",
    ticker: "FB",
    name: "Meta Platforms Inc Class A",
  };
  function onlyMetaInStore() {
    vi.mocked(getFundamentalsForTicker).mockImplementation(async (t: string) =>
      t === FB.symbol
        ? {
            ticker: t,
            rows: [
              { ...CLEAN_ROW, sec_facts: { eps_basic: { value: 1, source: "us_gaap" } } } as never,
            ],
          }
        : null,
    );
    vi.mocked(fundamentalsStoreTicker).mockResolvedValue("META");
    vi.mocked(fetchLatestMetricsWithFallback).mockResolvedValue({
      teo: "2026-12-18",
      metrics: { market_cap: 700 },
    } as never);
  }

  it("refuses FB even when Meta's fundamentals exist", async () => {
    onlyMetaInStore();
    const refusal = {
      code: "ticker_reassigned" as const,
      message: "FB now belongs to the ProShares ETF.",
      current_holder: { symbol: "BW-BBG01VRMNFB1", name: "ProShares S&P 500 Dynamic Buffer ETF" },
      former_holder: { symbol: FB.symbol, name: FB.name, current_ticker: "META", ended_on: null },
    };
    vi.mocked(resolveSymbolByTicker).mockImplementationOnce(async (ticker, options) => {
      options?.refusals?.set(ticker, refusal);
      return null;
    });
    const res = await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: "ticker_reassigned", refusal });
    expect(getFundamentalsForTicker).not.toHaveBeenCalledWith(FB.symbol, expect.anything());
  });

  it("checks today's holder even when the store has the former holder under the requested label", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({ ticker: "FB", rows: [CLEAN_ROW as never] });
    const refusal = { code: "ticker_reassigned" as const, message: "FB has a new uncovered holder." };
    vi.mocked(resolveSymbolByTicker).mockImplementationOnce(async (ticker, options) => {
      options?.refusals?.set(ticker, refusal);
      return null;
    });
    const res = await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: "ticker_reassigned", refusal });
    expect(resolveSymbolByTicker).toHaveBeenCalledTimes(1);
    expect(getFundamentalsForTicker).toHaveBeenCalledTimes(1);
  });

  it("withholds a degraded direct hit on a disputed label", async () => {
    vi.mocked(getFundamentalsForTicker).mockResolvedValue({ ticker: "FB", rows: [CLEAN_ROW] });
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({ ...FB, resolution_degraded: true } as never);
    expect((await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext)).status).toBe(404);
    expect(resolveSymbolByTicker).toHaveBeenCalledTimes(1);
  });

  it("a market cap older than the current release is not served for another ticker", async () => {
    onlyMetaInStore();
    vi.mocked(resolveSymbolByTicker).mockResolvedValue(FB as never);
    vi.mocked(fetchLatestMetricsWithFallback).mockResolvedValue({
      teo: "2026-06-30", // METADATA.data_as_of is 2026-07-03
      metrics: { market_cap: 700 },
    } as never);
    const body = await (await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext)).json();
    expect(body.market_cap.value).toBeNull();
  });

  it("a symbol id used as the store's label is never served; the name stands alone", async () => {
    onlyMetaInStore();
    vi.mocked(resolveSymbolByTicker).mockResolvedValue(FB as never);
    vi.mocked(fundamentalsStoreTicker).mockResolvedValue(FB.symbol);
    const res = await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext);
    const body = await res.json();
    expect(body.answered_by).toEqual({ ticker: null, name: "Meta Platforms Inc Class A" });
    expect(JSON.stringify(body)).not.toContain(FB.symbol);
    expect(res.headers.get("X-Ticker-Holder-Ticker")).toBeNull();
  });

  it("a delisted company's last market cap is not served as current", async () => {
    onlyMetaInStore();
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({
      ...FB,
      resolved_via: "most_recent_holder",
      delisted: true,
    } as never);
    const body = await (await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext)).json();
    expect(body).toMatchObject({ delisted: true, answered_by: { ticker: "META" } });
    expect(body.market_cap.value).toBeNull();
  });

  it("an answer that cannot be named, or was not verified, stays 404", async () => {
    onlyMetaInStore();
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({ ...FB, resolution_degraded: true } as never);
    expect((await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext)).status).toBe(404);

    vi.mocked(resolveSymbolByTicker).mockResolvedValue({ ...FB, name: null } as never);
    vi.mocked(fundamentalsStoreTicker).mockResolvedValue("META_OLD");
    expect((await fundamentalsGET(req("/api/fundamentals/FB"), fakeContext)).status).toBe(404);
  });

  it("a ticker the store knows is answered directly, with no disclosure fields", async () => {
    onlyGoogInStore();
    vi.mocked(resolveSymbolByTicker).mockResolvedValue({ symbol: GOOG_ID, ticker: "GOOG" } as never);
    const body = await (await fundamentalsGET(req("/api/fundamentals/GOOG"), fakeContext)).json();
    expect(getFundamentalsForTicker).toHaveBeenCalledTimes(1);
    expect(resolveSymbolByTicker).toHaveBeenCalledTimes(1);
    expect(body).not.toHaveProperty("resolved_via");
    expect(body.rows[0].sec_facts).toHaveProperty("eps_basic");
    expect(body.market_cap.value).toBe(3_425_231_175_680);
  });
});
