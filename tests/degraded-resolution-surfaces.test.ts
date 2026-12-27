import React from "react";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => {
  const row = { symbol: "test-former-holder", ticker: "FB", name: "Former holder", resolution_degraded: true };
  const latest = { teo: "2026-12-18", metrics: { vol_23d: 0.3 } };
  return {
    row,
    latest,
    fetchSummary: vi.fn(async () => new Map([[row.symbol, latest]])),
    fetchHistory: vi.fn(async () => []),
    fetchMetrics: vi.fn(async () => latest),
    refusal: { code: "ticker_reassigned", message: "FB has a new uncovered holder." },
  };
});

vi.mock("@/lib/dal/risk-engine-v3", () => ({
  resolveSymbolByTicker: vi.fn(async (_ticker, options) => {
    if (_ticker === "LB") {
      options?.refusals?.set(_ticker, stubs.refusal);
      return null;
    }
    return _ticker === "FB" ? stubs.row : { ...stubs.row, ticker: _ticker, symbol: _ticker, resolution_degraded: false };
  }),
  resolveSymbolsByTickers: vi.fn(async () => new Map([["FB", stubs.row]])),
  fetchBatchLatestSummary: stubs.fetchSummary,
  fetchBatchHistory: stubs.fetchHistory,
  fetchLatestMetrics: stubs.fetchMetrics,
  fetchLatestMetricsWithFallback: stubs.fetchMetrics,
}));
vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling: (handler: unknown) => handler,
}));
vi.mock("@/lib/dal/risk-metadata", () => ({ getRiskMetadata: async () => ({}) }));
vi.mock("@/lib/dal/response-headers", () => ({ addMetadataHeaders: () => {}, buildMetadataBody: () => ({}) }));
vi.mock("@/lib/supabase/auth-helper", () => ({ authenticateRequest: async () => ({ user: { id: "test" } }) }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not found"); } }));
vi.mock("@vercel/og", () => ({ ImageResponse: Response }));

import { GET as batchMetrics } from "@/app/api/batch/latest-metrics/route";
import { GET as walkthrough } from "@/app/api/landing/walkthrough-chart/route";
import { GET as ogCard } from "@/app/api/og/[ticker]/route";
import tickerPage from "@/app/ticker/[symbol]/page";
import { TOOL_MAP } from "@/lib/chat/tools";
import { fetchBatchLstar } from "@/lib/risk/batch-lstar-service";

beforeEach(() => {
  vi.clearAllMocks();
});

it("omits a degraded resolution from batch latest metrics", async () => {
  const response = await batchMetrics(new NextRequest("http://test/api/batch/latest-metrics?tickers=FB"));
  expect(response.status).toBe(404);
  expect(stubs.fetchSummary).not.toHaveBeenCalled();
});

it("treats a degraded resolution as unknown in the walkthrough", async () => {
  const response = await walkthrough(new NextRequest("http://test/api/landing/walkthrough-chart?ticker=FB"));
  expect(await response.json()).toMatchObject({ error: "Unknown ticker" });
  expect(response.status).toBe(404);
  expect(stubs.fetchHistory).not.toHaveBeenCalled();
});

it("treats a degraded resolution as unknown on the ticker page", async () => {
  vi.stubGlobal("React", React);
  try {
    await expect(tickerPage({ params: Promise.resolve({ symbol: "FB" }), searchParams: Promise.resolve({}) }))
      .rejects.toThrow("not found");
    expect(stubs.fetchMetrics).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("renders an OG card without fetching metrics for a degraded resolution", async () => {
  vi.stubGlobal("React", React);
  try {
    const response = await ogCard(new Request("http://test/api/og/FB"), { params: Promise.resolve({ ticker: "FB" }) });
    expect(response.status).toBe(200);
    expect(stubs.fetchMetrics).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("treats a degraded resolution as unknown in chat metrics", async () => {
  await expect(TOOL_MAP.get_risk_metrics.executor({ ticker: "FB" })).rejects.toThrow("Symbol not found");
  await expect(TOOL_MAP.compare_tickers.executor({ tickers: ["FB", "AAPL", "NVDA"] })).resolves.toMatchObject({
    comparison: [expect.objectContaining({ ticker: "AAPL" }), expect.objectContaining({ ticker: "NVDA" })],
    unresolved: expect.arrayContaining([{ ticker: "FB", reason: "symbol not found" }]),
  });
  expect(stubs.fetchMetrics).toHaveBeenCalledTimes(2);
});

it("compares stocks without a closing price or market cap, and keeps both for one stock", async () => {
  const served = { vol_23d: 0.3, l3_mkt_hr: -1, price_close: 100, market_cap: 5e11 };
  stubs.fetchMetrics.mockResolvedValue({ teo: "2026-12-24", metrics: served });
  const out = (await TOOL_MAP.compare_tickers.executor({ tickers: ["AAPL", "NVDA"] })) as {
    comparison: { metrics: Record<string, unknown> }[];
    shared_axis: string[];
  };
  expect(out.comparison).toHaveLength(2);
  for (const r of out.comparison) {
    expect(Object.keys(r.metrics)).toEqual(out.shared_axis);
    expect(r.metrics).toMatchObject({ vol_23d: 0.3, l3_mkt_hr: -1 });
  }
  expect(JSON.stringify(out)).not.toMatch(/price_close|market_cap/);
  await expect(TOOL_MAP.get_risk_metrics.executor({ ticker: "AAPL" })).resolves.toMatchObject({
    metrics: { price_close: 100, market_cap: 5e11, vol_23d: 0.3 },
  });
  // Both tools ask for the same keys, so both answer as of the same date.
  const asked = stubs.fetchMetrics.mock.calls.map((c: unknown[]) => c[1]);
  expect(asked.every((keys: unknown) => JSON.stringify(keys) === JSON.stringify(asked[0]))).toBe(true);
});

it("passes the confirmed holder refusal through batch Lstar", async () => {
  const response = await fetchBatchLstar({ tickers: ["LB"] });
  expect(response.results.LB).toMatchObject({ status: "not_found", reason: "ticker_reassigned", refusal: stubs.refusal });
});
