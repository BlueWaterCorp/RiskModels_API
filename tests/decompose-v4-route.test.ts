/**
 * POST /api/v4/decompose — the L3 attribution with the size/value split nested
 * under the residual, served only when the split adds back to the residual.
 *
 * Rows are NVDA (BW-BBG000BBJQV0) as published in ds_erm3_hedge_weights:
 * 2026-10-22, the day the split was refreshed (it reconciles), and 2026-12-10,
 * 14 sessions after the 2026-11-20 refresh (it does not: 0.5046 vs 0.4604).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling: <T extends (...args: unknown[]) => unknown>(handler: T) => handler,
}));

vi.mock("@/lib/dal/risk-engine-v3", () => ({
  resolveSymbolByTicker: vi.fn(),
  fetchLatestMetricsWithFallback: vi.fn(),
}));

vi.mock("@/lib/dal/risk-metadata", () => ({
  getRiskMetadata: vi.fn(),
}));

import { NextRequest, type NextResponse } from "next/server";
import {
  fetchLatestMetricsWithFallback,
  resolveSymbolByTicker,
} from "@/lib/dal/risk-engine-v3";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import type { BillingContext } from "@/lib/agent/billing-middleware";
import { POST as wrappedPOST } from "@/app/api/v4/decompose/route";

const v4POST = wrappedPOST as unknown as (
  req: NextRequest,
  ctx: BillingContext,
) => Promise<NextResponse>;

const mockResolve = resolveSymbolByTicker as unknown as ReturnType<typeof vi.fn>;
const mockFetch = fetchLatestMetricsWithFallback as unknown as ReturnType<typeof vi.fn>;
const mockMetadata = getRiskMetadata as unknown as ReturnType<typeof vi.fn>;

const SYMBOL = {
  symbol: "BW-BBG000BBJQV0",
  ticker: "NVDA",
  sector_etf: "XLK",
  subsector_etf: "SMH",
};

const ROW_20261022 = {
  teo: "2026-10-22",
  metrics: {
    l3_mkt_er: 0.416398823261261,
    l3_sec_er: 0.11304233968257904,
    l3_sub_er: -0.007320650853216648,
    l3_res_er: 0.47787949442863464,
    l3_mkt_hr: -0.4777258038520813,
    l3_sec_hr: -0.0951906070113182,
    l3_sub_hr: -0.5018845796585083,
    style_er_l3: 0.05139173,
    stock_specific_er_l3: 0.42380685,
  },
};

const ROW_20261210 = {
  teo: "2026-12-10",
  metrics: {
    l3_mkt_er: 0.43886977434158325,
    l3_sec_er: 0.08585897088050842,
    l3_sub_er: 0.014832166023552418,
    l3_res_er: 0.4604390859603882,
    l3_mkt_hr: -0.8745205998420715,
    l3_sec_hr: 0.3554896414279938,
    l3_sub_hr: -0.7721588015556335,
    style_er_l3: 0.03508831,
    stock_specific_er_l3: 0.46946776,
  },
};

function post(body: unknown) {
  return new NextRequest("http://x/api/v4/decompose", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const ctx = { capabilityId: "decompose-position" } as BillingContext;

beforeEach(() => {
  vi.clearAllMocks();
  mockResolve.mockResolvedValue(SYMBOL);
  mockMetadata.mockResolvedValue({
    model_version: "3.0",
    data_as_of: "2026-12-10",
    factor_set_id: "SPY_uni_mc_3000",
    universe_size: 16924,
    wiki_uri: "",
    factors: ["SPY"],
  });
});

describe("POST /api/v4/decompose", () => {
  it("serves the split under the residual on a day it reconciles", async () => {
    mockFetch.mockResolvedValue(ROW_20261022);
    const res = await v4POST(post({ ticker: "NVDA" }), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    const d = body.decomposition;
    expect(Object.keys(d)).toEqual(["market", "industry", "residual"]);
    expect(d.residual.explained_variance).toBeCloseTo(0.47787949442863464, 12);
    expect(d.residual.split_status).toBe("reconciled");
    expect(d.residual.split.style.explained_variance).toBeCloseTo(0.05139173, 8);
    expect(d.residual.split.stock_specific.explained_variance).toBeCloseTo(0.42380685, 8);
    expect(body._data_health.er_sum).toBeCloseTo(1, 6);
    expect(body.basis).toBe("L3");
  });

  it("withholds the split when it no longer adds back to the residual", async () => {
    mockFetch.mockResolvedValue(ROW_20261210);
    const body = await (await v4POST(post({ ticker: "NVDA" }), ctx)).json();
    const d = body.decomposition;
    expect(d.residual.explained_variance).toBeCloseTo(0.4604390859603882, 12);
    expect(d.residual.split).toBeNull();
    expect(d.residual.split_status).toBe("not_reconciled");
    expect(d.market.hedge_notional_per_1_long).toBeCloseTo(-0.8745205998420715, 12);
    expect(body._data_health.er_sum).toBeCloseTo(1, 6);
  });

  it("serves no skill statistics, rankings or size/value betas", async () => {
    mockFetch.mockResolvedValue(ROW_20261022);
    const body = await (await v4POST(post({ ticker: "NVDA" }), ctx)).json();
    const text = JSON.stringify(body);
    for (const k of ["sharpe_36m", "inference", "rank_percentile", "exposures", "\"style\":{\"explained_variance\":0.05139173,\"hedgeable\""]) {
      expect(text).not.toContain(k);
    }
    const keys = mockFetch.mock.calls[0][1] as string[];
    expect(keys).not.toContain("stock_specific_sharpe_36m");
    expect(keys).not.toContain("style_er");
  });

  it("rejects basis=lstar", async () => {
    const res = await v4POST(post({ ticker: "NVDA", basis: "lstar" }), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("lstar basis was removed");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
