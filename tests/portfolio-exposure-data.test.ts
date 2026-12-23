import type { ResolveTickerOptions } from "@/lib/dal/risk-engine-v3";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SNAP = "2026-10-07";
// 300 consecutive days ending on the snapshot date.
const days = Array.from({ length: 300 }, (_, i) => {
  const d = new Date(`${SNAP}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (299 - i));
  return d.toISOString().slice(0, 10);
});

const registry: Record<string, Record<string, unknown>> = {
  NVDA: { symbol: "S-NVDA", ticker: "NVDA", asset_type: "stock", sector_etf: "XLK", subsector_etf: "SMH" },
  AMD: { symbol: "S-AMD", ticker: "AMD", asset_type: "stock", sector_etf: "XLK", subsector_etf: "SMH" },
  OLD: { symbol: "S-OLD", ticker: "OLD", asset_type: "stock", sector_etf: "XLF", subsector_etf: null },
  NEWCO: { symbol: "S-NEW", ticker: "NEWCO", asset_type: "stock", sector_etf: "XLK", subsector_etf: null },
  SPY: { symbol: "E-SPY", ticker: "SPY", asset_type: "etf", sector_etf: null, subsector_etf: null },
  XLK: { symbol: "E-XLK", ticker: "XLK", asset_type: "etf", sector_etf: null, subsector_etf: null },
  SMH: { symbol: "E-SMH", ticker: "SMH", asset_type: "etf", sector_etf: null, subsector_etf: null },
  XLF: { symbol: "E-XLF", ticker: "XLF", asset_type: "etf", sector_etf: null, subsector_etf: null },
  // On the ERM3 register (priced), but its returns start inside the window.
  HYG: { symbol: "E-HYG", ticker: "HYG", asset_type: "etf", sector_etf: null, subsector_etf: null },
  // In the ETF catalog only: resolves, but the store has no returns for it.
  EWJ: { symbol: "E-EWJ", ticker: "EWJ", asset_type: "etf", sector_etf: null, subsector_etf: null },
};

const fullMetrics = (over: Record<string, number | null> = {}) => ({
  stock_var: 9e-4, l1_mkt_beta: 1.8, l1_mkt_hr: -1.8, l2_mkt_hr: -0.9, l2_sec_hr: -0.8,
  l3_mkt_hr: -0.5, l3_sec_hr: -0.4, l3_sub_hr: -0.7,
  l3_mkt_er: 0.3, l3_sec_er: 0.1, l3_sub_er: 0.2, l3_res_er: 0.4,
  l1_res_er: 0.6, l2_res_er: 0.5, lstar_level: 3, ...over,
});

const latestRows: Record<string, { teo: string; metrics: Record<string, number | null> }> = {
  // AMD's subsector leg is 0 in the latest table; Zarr has the real value.
  "S-NVDA": { teo: SNAP, metrics: fullMetrics() },
  "S-AMD": { teo: SNAP, metrics: fullMetrics({ l3_sub_hr: 0, l1_mkt_beta: 2.0 }) },
  "S-OLD": { teo: "2026-09-30", metrics: fullMetrics() },
  // Listed recently: in the model at the snapshot date, but every estimate empty.
  "S-NEW": { teo: SNAP, metrics: Object.fromEntries(Object.keys(fullMetrics()).map((k) => [k, null])) },
};

const historyCalls: Array<{ symbols: string[]; keys: string[]; opts: Record<string, unknown> }> = [];

vi.mock("@/lib/dal/risk-engine-v3", () => ({
  resolveSymbolsByTickers: vi.fn(async (ts: string[], options: ResolveTickerOptions) => {
    if (ts.includes("FB")) options.refusals?.set("FB", {
      code: "ticker_reassigned", message: "FB has a new holder.",
      current_holder: { symbol: "BW-BBG01VRMNFB1", name: "ProShares S&P 500 Dynamic Buffer ETF" },
    });
    const m = new Map();
    for (const t of ts) if (registry[t]) m.set(t, registry[t]);
    return m;
  }),
  resolveSymbolByTicker: vi.fn(async () => null),
  fetchBatchLatestSummary: vi.fn(async (syms: string[]) => {
    const m = new Map();
    for (const s of syms) if (latestRows[s]) m.set(s, latestRows[s]);
    return m;
  }),
  fetchBatchHistory: vi.fn(async (symbols: string[], keys: string[], opts: Record<string, unknown>) => {
    historyCalls.push({ symbols, keys, opts });
    // The real DAL serves nothing when any key is outside Zarr (isZarrHistoryPath).
    if (keys.some((k) => ["l1_mkt_beta", "l2_sec_beta", "l3_sub_beta"].includes(k))) return [];
    if (keys.includes("returns_gross")) {
      return symbols.filter((s) => s !== "E-EWJ").flatMap((s, k) =>
        days.filter((_, i) => s !== "E-HYG" || i >= 200).map((d, i) => ({
          symbol: s, teo: d, periodicity: "daily", metric_key: "returns_gross",
          metric_value: Math.sin(i * (k + 1)) / 100,
        })),
      );
    }
    // Historical read (as_of): two dates for NVDA and AMD, newest after the requested date.
    // Like the real reader, lstar_level is clamped to its 2013-01-01 served floor.
    if (opts.startDate !== opts.endDate) {
      if (keys.includes("lstar_level") && String(opts.endDate) < "2013-01-01") return [];
      const row = (symbol: string, teo: string, key: string, value: number) => ({
        symbol, teo, periodicity: "daily", metric_key: key, metric_value: value,
      });
      const out = [];
      for (const [sym, hr] of [["S-NVDA", -1.5], ["S-AMD", -2.2]] as const) {
        for (const teo of ["2012-06-28", "2012-06-29", "2024-06-27", "2024-06-28", "2024-07-01"]) {
          const m = fullMetrics({ l1_mkt_hr: teo === "2024-06-28" ? hr : -9 });
          for (const [k, v] of Object.entries(m)) {
            if (k !== "l1_mkt_beta" && v != null && keys.includes(k)) out.push(row(sym, teo, k, v as number));
          }
        }
      }
      return out.filter((r) => r.teo <= String(opts.endDate) && r.teo >= String(opts.startDate));
    }
    // Zarr overlay read: AMD's real subsector leg at the snapshot date only.
    return symbols.includes("S-AMD")
      ? [{ symbol: "S-AMD", teo: SNAP, periodicity: "daily", metric_key: "l3_sub_hr", metric_value: -0.9 }]
      : [];
  }),
}));

vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling: (handler: (req: Request, context: unknown) => Promise<Response>) =>
    (req: Request) => handler(req, { userId: "u1", requestId: "test", costUsd: 0 }),
}));
vi.mock("@/lib/dal/risk-metadata", () => ({ getRiskMetadata: async () => ({}) }));
vi.mock("@/lib/dal/response-headers", () => ({ addMetadataHeaders: () => {}, buildMetadataBody: () => ({}) }));
vi.mock("@/lib/identity/transition-positions", () => ({ transitionPositions: vi.fn() }));
import { transitionPositions } from "@/lib/identity/transition-positions";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/portfolio/exposure/route";

import {
  EXPOSURE_AS_OF_EARLIEST,
  asOfBeforeEarliest,
  computePortfolioExposure,
} from "@/lib/portfolio/signed-exposure-data";

describe("computePortfolioExposure (loader)", () => {
  beforeEach(() => {
    historyCalls.length = 0;
  });

  it("nets repeated tickers, fills empty hedge legs from Zarr, drops stale and unknown names", async () => {
    const out: any = await computePortfolioExposure(
      [
        { ticker: "NVDA", value: 60_000 },
        { ticker: "nvda", value: 40_000 },
        { ticker: "AMD", value: -50_000 },
        { ticker: "OLD", value: 10_000 },
        { ticker: "NOPE", value: 5_000 },
        { ticker: "SPY", value: -20_000 },
      ],
      { lookbackDays: 252 },
    );

    expect(out.as_of.snapshot_teo).toBe(SNAP);
    expect(out.as_of.covariance_end).toBe(SNAP);
    expect(out.as_of.vintage_aligned).toBe(true);
    expect(out.book.gross_usd).toBe(185_000);
    expect(out.book.modelled_stocks).toBe(2);
    expect(out.book.direct_etfs).toBe(1);

    // NVDA netted to 100k; AMD's subsector leg came from Zarr (-0.9), not 0.
    const l3 = out.hedges.l3.stock_hedge_trade_usd;
    expect(l3.SMH).toBeCloseTo(100_000 * -0.7 + -50_000 * -0.9, 2);

    const reasons = Object.fromEntries(out.coverage.dropped.map((d: any) => [d.ticker, d.reason]));
    expect(reasons).toEqual({ OLD: "not_at_snapshot_teo", NOPE: "symbol_not_found" });
    const old = out.coverage.dropped.find((d: any) => d.ticker === "OLD");
    expect(old.teo).toBe("2026-09-30");
    expect(old.detail).toContain("dated 2026-09-30, not the common model date 2026-10-07");
    expect(out.coverage.dropped.find((d: any) => d.ticker === "NOPE").detail).toMatch(/not found/);
    const codes = out.warnings.map((w: any) => w.code);
    expect(codes).toContain("not_at_snapshot_teo");
    expect(codes).not.toContain("share_class_netted");

    // The Zarr overlay read is pinned to the snapshot date.
    const overlay = historyCalls.find((c) => !c.keys.includes("returns_gross"))!;
    expect(overlay.symbols).toEqual(["S-AMD"]);
    expect(overlay.opts.startDate).toBe(SNAP);
    expect(overlay.opts.endDate).toBe(SNAP);
    // The covariance read ends on the snapshot date.
    const covRead = historyCalls.find((c) => c.keys.includes("returns_gross"))!;
    expect(covRead.opts.endDate).toBe(SNAP);

    // SPY held directly offsets part of the stock hedge.
    expect(out.hedges.l1.direct_etf_exposure_usd.SPY).toBe(-20_000);
    expect(out.risk.systematic.daily_vol_usd).toBeGreaterThan(0);
  });

  it("drops a name with too little history as insufficient_history", async () => {
    const out: any = await computePortfolioExposure(
      [
        { ticker: "NVDA", value: 100_000 },
        { ticker: "NEWCO", value: 20_000 },
      ],
      { lookbackDays: 252 },
    );
    expect(out.coverage.dropped).toEqual([
      {
        ticker: "NEWCO",
        value_usd: 20_000,
        reason: "insufficient_history",
        detail: "Fewer than 126 trading days of returns, so the risk model has no estimate for this name yet.",
      },
    ]);
    expect(out.book.modelled_stocks).toBe(1);
  });

  it("returns an error when nothing in the book is modelled", async () => {
    const out: any = await computePortfolioExposure([{ ticker: "NOPE", value: 1_000 }], { lookbackDays: 252 });
    expect(out.error).toBe("no_risk_metrics");
    expect(out.dropped[0].reason).toBe("symbol_not_found");
  });

  it("returns an error when every stock lacks history and no ETF is held", async () => {
    const out: any = await computePortfolioExposure([{ ticker: "NEWCO", value: 20_000 }], { lookbackDays: 252 });
    expect(out.error).toBe("no_risk_metrics");
    expect(out.dropped).toMatchObject([{ ticker: "NEWCO", value_usd: 20_000, reason: "insufficient_history" }]);
    expect(out.dropped[0].detail).toMatch(/126 trading days/);
  });

  it("models an ETF-only book at the latest market date", async () => {
    const out: any = await computePortfolioExposure(
      [
        { ticker: "SPY", value: -50_000 },
        { ticker: "XLK", value: 50_000 },
      ],
      { lookbackDays: 252 },
    );
    expect(out.error).toBeUndefined();
    expect(out.as_of.snapshot_teo).toBe(SNAP);
    expect(out.book.modelled_stocks).toBe(0);
    expect(out.book.direct_etfs).toBe(2);
    expect(out.risk.systematic.daily_vol_usd).toBeGreaterThan(0);
    expect(out.coverage.by_calculation.systematic).toBe(1);
  });

  it("warns when two tickers net into one model security", async () => {
    registry.GOOG = { symbol: "S-GOOG", ticker: "GOOG", asset_type: "stock", sector_etf: "XLK", subsector_etf: "SMH" };
    registry.GOOGL = { ...registry.GOOG, ticker: "GOOGL" };
    latestRows["S-GOOG"] = { teo: SNAP, metrics: fullMetrics({ l3_sub_hr: -0.5 }) };
    try {
      const out: any = await computePortfolioExposure(
        [
          { ticker: "GOOGL", value: 100_000 },
          { ticker: "GOOG", value: -100_000 },
          { ticker: "NVDA", value: 50_000 },
        ],
        { lookbackDays: 252 },
      );
      const w = out.warnings.find((x: any) => x.code === "share_class_netted");
      expect(w.tickers).toEqual(["GOOGL", "GOOG"]);
      expect(out.book.modelled_stocks).toBe(2);
    } finally {
      delete registry.GOOG;
      delete registry.GOOGL;
      delete latestRows["S-GOOG"];
    }
  });
  it("holds both names of a renamed ETF as one position under the current name", async () => {
    // The resolver labels a row with the requested ticker (SPLG -> SPYM).
    registry.SPYM = { symbol: "E-SPYM", ticker: "SPYM", asset_type: "etf", sector_etf: null, subsector_etf: null };
    registry.SPLG = { ...registry.SPYM, modelled_ticker: "SPYM", ticker: "SPLG" };
    const run = (positions: Array<{ ticker: string; value: number }>): Promise<any> =>
      computePortfolioExposure([{ ticker: "NVDA", value: 50_000 }, ...positions], { lookbackDays: 252 });
    try {
      const one = await run([{ ticker: "SPYM", value: 30_000 }]);
      for (const pair of [
        [{ ticker: "SPLG", value: 10_000 }, { ticker: "SPYM", value: 20_000 }],
        [{ ticker: "SPYM", value: 20_000 }, { ticker: "SPLG", value: 10_000 }],
      ]) {
        const both = await run(pair);
        expect(both.coverage.dropped).toEqual([]);
        expect(both.partial).toBeUndefined();
        expect(both.book.direct_etfs).toBe(1);
        expect(both.hedges.l1.direct_etf_exposure_usd).toEqual({ SPYM: 30_000 });
        expect(both.risk).toEqual(one.risk);
        expect(both.warnings.find((x: any) => x.code === "share_class_netted").tickers).toEqual(pair.map((p) => p.ticker));
      }
      const old = await run([{ ticker: "SPLG", value: 30_000 }]);
      expect(old.coverage.dropped).toEqual([]);
      expect(old.hedges.l1.direct_etf_exposure_usd).toEqual({ SPLG: 30_000 });
      expect(old.warnings.some((x: any) => x.code === "share_class_netted")).toBe(false);
    } finally {
      delete registry.SPYM;
      delete registry.SPLG;
    }
  });

  it("an offsetting pair of one unpriced fund leaves total volatility; a net position does not", async () => {
    // HYG has gaps in the window; HYGOLD stands for its former name.
    registry.HYGOLD = { ...registry.HYG, ticker: "HYGOLD", modelled_ticker: "HYG" };
    const run = (old: number, hyg = 10_000): Promise<any> => computePortfolioExposure(
      [{ ticker: "NVDA", value: 50_000 }, { ticker: "HYG", value: hyg }, { ticker: "HYGOLD", value: old }],
      { lookbackDays: 252 },
    );
    try {
      const flat = await run(-10_000);
      expect(flat.coverage.dropped.map((d: any) => [d.ticker, d.value_usd])).toEqual([["HYG", 10_000], ["HYGOLD", -10_000]]);
      expect(flat.partial).toBeUndefined();
      expect(flat.risk.total.daily_vol_usd).toBeGreaterThan(0);
      const net = await run(-4_000);
      expect(net.partial).toBe(true);
      expect(net.risk.total.daily_vol_usd).toBeNull();
      // One dollar left over is a position, however large the two sides are.
      for (const size of [1_000_000_000, 600_000_000_000]) {
        const dollar = await run(1 - size, size);
        expect(dollar.partial).toBe(true);
        expect(dollar.risk.total.daily_vol_usd).toBeNull();
      }
      // The pair's net decides, even when each side alone nets to about zero.
      const cent: any = await computePortfolioExposure(
        [
          { ticker: "NVDA", value: 50_000 },
          { ticker: "HYG", value: 12_000_000 }, { ticker: "HYG", value: -11_999_999.98 },
          { ticker: "HYGOLD", value: 10_000 }, { ticker: "HYGOLD", value: -10_000.01 },
        ],
        { lookbackDays: 252 },
      );
      expect(cent.partial).toBe(true);
      // Rounding while summing lots is not a position, in either order.
      for (const lots of [[1_000_000, 0.1, -1_000_000], [1_000_000, -1_000_000, 0.1], [0.1, 0.2, -0.2]]) {
        const summed: any = await computePortfolioExposure(
          [{ ticker: "NVDA", value: 50_000 }, ...lots.map((value) => ({ ticker: "HYG", value })), { ticker: "HYGOLD", value: -0.1 }],
          { lookbackDays: 252 },
        );
        expect(summed.partial).toBeUndefined();
        expect(summed.risk.total.daily_vol_usd).toBeGreaterThan(0);
      }
    } finally {
      delete registry.HYGOLD;
    }
  });

  it("as_of reads Zarr at the newest row on or before the date, with L1 beta = -l1_mkt_hr", async () => {
    const out: any = await computePortfolioExposure(
      [
        { ticker: "NVDA", value: 100_000 },
        { ticker: "AMD", value: -50_000 },
      ],
      { lookbackDays: 252, asOf: "2024-06-30" },
    );
    // 2024-07-01 is after as_of and must not be used; 2024-06-28 is the newest on or before it.
    expect(out.as_of.requested_as_of).toBe("2024-06-30");
    expect(out.as_of.snapshot_teo).toBe("2024-06-28");
    expect(out.beta.stock_beta_usd).toBeCloseTo(100_000 * 1.5 + -50_000 * 2.2, 2);

    // Two reads over the same window: the model keys, and lstar_level on its own
    // (its 2013-01-01 served floor must not clamp the model read).
    const stockReads = historyCalls.filter((c) => !c.keys.includes("returns_gross"));
    expect(stockReads).toHaveLength(2);
    expect(stockReads[0]!.keys).not.toContain("l1_mkt_beta");
    expect(stockReads[0]!.keys).not.toContain("lstar_level");
    expect(stockReads[1]!.keys).toEqual(["lstar_level"]);
    for (const r of stockReads) {
      expect(r.opts.startDate).toBe("2024-06-20");
      expect(r.opts.endDate).toBe("2024-06-30");
    }
    const covRead = historyCalls.find((c) => c.keys.includes("returns_gross"))!;
    expect(covRead.opts.endDate).toBe("2024-06-28");
  });

  it("before 2013 (no L* served) hedges every name at L3 and warns", async () => {
    const book = [
      { ticker: "NVDA", value: 100_000 },
      { ticker: "AMD", value: -50_000 },
    ];
    const out: any = await computePortfolioExposure(book, { lookbackDays: 252, asOf: "2012-06-30" });
    expect(out.error).toBeUndefined();
    expect(out.as_of.snapshot_teo).toBe("2012-06-29");
    expect(out.hedges.lstar.names_by_level).toEqual({ l1: 0, l2: 0, l3: 2 });
    expect(out.coverage.excluded_from_lstar).toEqual([]);
    const w = out.warnings.find((x: any) => x.code === "lstar_unavailable_l3_fallback");
    expect(w.tickers).toEqual(["NVDA", "AMD"]);
    expect(w.message).toMatch(/^L\* hedge levels are published from 2013-01-01\. 2 names have no L\* level/);
    // Same hedge as an explicit l3 request at that date.
    const l3: any = await computePortfolioExposure(book, { lookbackDays: 252, asOf: "2012-06-30", basis: "l3" });
    expect(out.hedges.lstar.stock_hedge_trade_usd).toEqual(l3.hedges.l3.stock_hedge_trade_usd);
    expect(l3.warnings.map((x: any) => x.code)).not.toContain("lstar_unavailable_l3_fallback");
  });

  it("names the earliest supported as_of (2011-12-07) for earlier dates", () => {
    expect(EXPOSURE_AS_OF_EARLIEST).toBe("2011-12-07");
    expect(asOfBeforeEarliest(undefined)).toBeNull();
    expect(asOfBeforeEarliest("2011-12-07")).toBeNull();
    const err = asOfBeforeEarliest("2011-06-30")!;
    expect(err.history_available_from).toBe("2011-12-07");
    expect(err.as_of).toBe("2011-06-30");
    expect(err.detail).toMatch(/^The earliest supported as_of is 2011-12-07\. Model history is served from the first date whose full estimation window is covered/);
  });

  it("names known ETFs it cannot price instead of symbol_not_found, with a pointer to /data/etf", async () => {
    const out: any = await computePortfolioExposure(
      [
        { ticker: "NVDA", value: 100_000 },
        { ticker: "EFA", value: 30_000 }, // ETF catalog, not in the symbol registry
        { ticker: "NOPE", value: 5_000 }, // on no list
        { ticker: "HYG", value: 20_000 }, // priced, gaps in the window
        { ticker: "EWJ", value: 10_000 }, // resolves, no returns in the store
      ],
      { lookbackDays: 252 },
    );
    const efa = out.coverage.dropped.find((d: any) => d.ticker === "EFA");
    expect(efa).toMatchObject({ value_usd: 30_000, reason: "etf_outside_priced_universe", see: "/api/data/etf/EFA" });
    expect(efa.detail).toMatch(/not in the priced ETF universe/);
    const nope = out.coverage.dropped.find((d: any) => d.ticker === "NOPE");
    expect(nope.reason).toBe("symbol_not_found");
    expect(nope.see).toBeUndefined();

    const excluded = Object.fromEntries(out.coverage.etfs_excluded_from_covariance.map((e: any) => [e.ticker, e]));
    expect(excluded.HYG).toMatchObject({ reason: "etf_no_return_history_in_window", see: "/api/data/etf/HYG" });
    expect(excluded.EWJ).toMatchObject({ reason: "etf_outside_priced_universe", see: "/api/data/etf/EWJ" });
    expect(excluded.HYG.detail).toMatch(/do not cover every day/);
    // ETFs held directly get a beta_to_spy row; without covariance it is null.
    const etfs = Object.fromEntries(out.scenario_inputs.etfs.map((e: any) => [e.ticker, e]));
    expect(etfs.HYG).toMatchObject({ beta_to_spy: null, held_usd: 20_000, in_covariance: false });
    expect(etfs.SPY.beta_to_spy).toBe(1);
    expect(typeof etfs.SMH.beta_to_spy).toBe("number");
  });

  it("passes top_contributors and include_positions through", async () => {
    const book = [
      { ticker: "NVDA", value: 100_000 },
      { ticker: "AMD", value: -50_000 },
    ];
    const one: any = await computePortfolioExposure(book, { lookbackDays: 252, topContributors: 1, includePositions: true });
    expect(one.risk.residual.top_contributors).toHaveLength(1);
    expect(one.scenario_inputs.positions.map((p: any) => p.ticker)).toEqual(["NVDA", "AMD"]);
    expect(one.beta.risk_basis.beta_usd).toEqual(expect.any(Number));
    const dflt: any = await computePortfolioExposure(book, { lookbackDays: 252 });
    expect(dflt.risk.residual.top_contributors).toHaveLength(2);
    expect(dflt.scenario_inputs.positions).toBeUndefined();
  });
});

it("POST /portfolio/exposure refuses FB and nulls only the total volatility", async () => {
  const res = await POST(new NextRequest("http://test/api/portfolio/exposure", {
    method: "POST", body: JSON.stringify({ positions: [{ ticker: "NVDA", value: 6000 }, { ticker: "FB", value: 4000 }] }),
  }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({
    partial: true,
    coverage: {
      input_gross_usd: 10000, modelled_stock_gross_usd: 6000,
      dropped: [{
        ticker: "FB", value_usd: 4000, reason: "ticker_reassigned",
        refusal: { current_holder: { symbol: "BW-BBG01VRMNFB1" } },
      }],
    },
    risk: {
      total: { daily_variance_usd2: null, daily_vol_usd: null, annual_vol_usd: null },
      systematic: { annual_vol_usd: expect.any(Number) },
      residual: { annual_vol_usd: expect.any(Number) },
    },
  });
});

it("reports a dropped ticker with zero net dollars and preserves total volatility", async () => {
  const res = await POST(new NextRequest("http://test/api/portfolio/exposure", {
    method: "POST",
    body: JSON.stringify({ positions: [
      { ticker: "NVDA", value: 60 }, { ticker: "BAD", value: 10.1 }, { ticker: "BAD", value: 20.2 }, { ticker: "BAD", value: -30.3 },
    ] }),
  }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.coverage.dropped).toEqual([expect.objectContaining({ ticker: "BAD", value_usd: expect.closeTo(0, 6) })]);
  expect(body).not.toHaveProperty("partial");
  expect(body.risk.total.annual_vol_usd).toEqual(expect.any(Number));
});

it.each([false, true])("withholds total risk only for a nonzero excluded net position (offset %s)", async (offset) => {
  const original = latestRows["S-AMD"];
  latestRows["S-AMD"] = { teo: SNAP, metrics: fullMetrics({ l3_res_er: null }) };
  try {
    const positions = [{ ticker: "NVDA", value: 60 }, { ticker: "AMD", value: 40 }];
    if (offset) positions.push({ ticker: "AMD", value: -40 });
    const res = await POST(new NextRequest("http://test/api/portfolio/exposure", {
      method: "POST", body: JSON.stringify({ positions }),
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.coverage.excluded_from_lstar).toEqual([expect.objectContaining({ ticker: "AMD" })]);
    if (offset) {
      expect(body).not.toHaveProperty("partial");
      expect(body.risk.total.annual_vol_usd).toEqual(expect.any(Number));
    } else {
      expect(body).toMatchObject({
        partial: true,
        coverage: { by_calculation: { total_risk: 0.6 } },
        risk: { total: { daily_variance_usd2: null, daily_vol_usd: null, annual_vol_usd: null } },
      });
    }
  } finally {
    latestRows["S-AMD"] = original;
  }
});

it.each([false, true])("reports the submitted book after a dated drop (offset %s)", async (offset) => {
  const long = { ticker: "NVDA", value: 60 };
  vi.mocked(transitionPositions).mockResolvedValueOnce({
    positions: [long],
    transitions: [{
      submitted_ticker: "LB", held_on: "2019-01-02", as_of: SNAP, status: "dropped",
      outcome: "held_security_differs_from_current_holder", identity_source: null,
      source_bw_sym_id: null, bw_sym_id: null, ticker: null, held_date_tickers: [],
      event_ids: [], steps: [], detail: "LB has a different holder.",
    }],
  });
  const positions = [long, { ticker: "LB", value: -40 }];
  if (offset) positions.push({ ticker: "LB", value: 40 });
  const res = await POST(new NextRequest("http://test/api/portfolio/exposure", {
    method: "POST", body: JSON.stringify({ positions, positions_as_of: "2019-01-02" }),
  }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({
    book: { gross_usd: offset ? 140 : 100, long_usd: offset ? 100 : 60, short_usd: -40,
      net_usd: offset ? 60 : 20, positions_submitted: positions.length, modelled_stocks: 1 },
    coverage: { modelled_stock_gross_usd: 60, dropped: [expect.objectContaining({ ticker: "LB", value_usd: offset ? 0 : -40 })] },
  });
  if (offset) {
    expect(body).not.toHaveProperty("partial");
    expect(body.risk.total.annual_vol_usd).toEqual(expect.any(Number));
  } else {
    expect(body.partial).toBe(true);
    expect(body.risk.total.annual_vol_usd).toBeNull();
  }
});
