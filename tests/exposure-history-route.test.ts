import type { TickerRefusal } from "@/lib/identity/ticker-policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EXPOSURE_PANEL_VARS } from "@/lib/dal/zarr-reader";

const billed: { count: number | null } = { count: null };

vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling:
    (handler: (req: unknown, ctx: unknown) => Promise<Response>) =>
    async (req: Request) => {
      const ctx: Record<string, unknown> = { requestId: "req-1", userId: "u1", costUsd: 5 };
      ctx.setBillableItemCount = (n: number) => {
        billed.count = n;
        ctx.costUsd = n > 25 ? 5 : 1.25;
      };
      return handler(req, ctx);
    },
}));
// No reviewed corporate-action events: every ticker resolves through today's registry (ERM3-73 windows empty).
vi.mock("@/lib/supabase/admin", () => {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in"]) q[m] = () => q;
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res);
  return { createAdminClient: () => ({ from: () => q }) };
});
vi.mock("@/lib/dal/risk-metadata", () => ({ getRiskMetadata: async () => ({}) }));
vi.mock("@/lib/dal/response-headers", () => ({ addMetadataHeaders: () => undefined, buildMetadataBody: () => ({}) }));

const registry: Record<string, Record<string, unknown>> = {
  NVDA: { symbol: "S-NVDA", ticker: "NVDA", asset_type: "stock", sector_etf: "XLK", subsector_etf: "SMH" },
  NEWCO: { symbol: "S-NEW", ticker: "NEWCO", asset_type: "stock", sector_etf: "XLK", subsector_etf: null },
  SPY: { symbol: "E-SPY", ticker: "SPY", asset_type: "etf", sector_etf: null, subsector_etf: null },
};
vi.mock("@/lib/portfolio/signed-exposure-data", () => ({
  resolveAll: vi.fn(async (ts: string[], _unused: undefined, refusals: Map<string, TickerRefusal>) => {
    if (ts.includes("FB")) refusals.set("FB", {
      code: "ticker_reassigned", message: "FB has a new holder.",
      current_holder: { symbol: "BW-BBG01VRMNFB1", name: "ProShares S&P 500 Dynamic Buffer ETF" },
    });
    return new Map(ts.filter((t) => registry[t]).map((t) => [t, registry[t]]));
  }),
}));

const panelCalls: Array<Record<string, unknown>> = [];
const empty = () => Object.fromEntries(EXPOSURE_PANEL_VARS.map((v) => [v, [null, null]]));
vi.mock("@/lib/dal/zarr-reader", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    readExposureMonthEndPanel: vi.fn(async (p: Record<string, unknown>) => (panelCalls.push(p), {
      teos: ["2026-08-31", "2026-09-30"],
      etfs: ["SPY", "XLK", "SMH"],
      cov: [new Float32Array(9).fill(1e-4), new Float32Array(9).fill(2e-4)],
      attrs: { built_utc: "2026-10-08T00:00:00Z", source_last_teo: "2026-10-07" },
      bySymbol: new Map<string, Record<string, Array<number | null>>>([
        ["S-NVDA", { ...empty(), l1_mkt_hr: [-1.8, -1.7], stock_var: [9e-4, 8e-4] }],
        ["S-NEW", empty()],
      ]),
    })),
  };
});
const sets = new Map<string, Record<string, string>>();
const failWrite = { on: false };
vi.mock("@/lib/supabase/storage", () => ({
  EXPOSURE_HISTORY_URL_TTL_SECONDS: 3600,
  serveExposureHistorySet: vi.fn(async (k: string) => sets.get(k) ?? null),
  writeExposureHistorySet: vi.fn(async (k: string, _b: unknown, files: Array<{ name: string }>) => {
    if (failWrite.on) throw new Error("upload failed");
    const urls = Object.fromEntries(files.map((f) => [f.name, `https://signed/${k}/${f.name}`]));
    sets.set(k, urls);
    return urls;
  }),
}));

import { POST } from "@/app/api/portfolio/exposure/history/route";
import { writeExposureHistorySet } from "@/lib/supabase/storage";

async function call(body: unknown) {
  const res = await (POST as unknown as (r: Request) => Promise<Response>)(
    new Request("http://test/api/portfolio/exposure/history", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
  return { status: res.status, body: await res.json() };
}

describe("POST /api/portfolio/exposure/history", () => {
  beforeEach(() => {
    billed.count = null;
    sets.clear();
    failWrite.on = false;
    panelCalls.length = 0;
    vi.mocked(writeExposureHistorySet).mockClear();
  });

  it("delivers signed Parquet URLs, bills names delivered, and lists drops", async () => {
    const { status, body } = await call({ tickers: ["NVDA", "NEWCO", "NOPE", "SPY"] });
    expect(status).toBe(200);
    expect(body.files.names.url).toMatch(/^https:\/\/signed\/[0-9a-f]{32}\/names$/);
    expect(body.files.cov.url).toMatch(/\/cov$/);
    expect(body.files.names.rows).toBe(2);
    expect(body.files.cached).toBe(false);
    expect(body.etfs_in_covariance).toEqual(["SPY", "XLK", "SMH"]);
    // NVDA delivered + SPY in the covariance = 2 billable names.
    expect(billed.count).toBe(2);
    expect(body._agent.cost_usd).toBe(1.25);
    expect(Object.fromEntries(body.dropped.map((d: any) => [d.ticker, d.reason]))).toEqual({
      NOPE: "symbol_not_found",
      NEWCO: "no_data_in_range",
    });
  });

  it("reuses the stored files for the same request on the same panel build", async () => {
    await call({ tickers: ["NVDA"] });
    const again = await call({ tickers: ["nvda"] });
    expect(again.body.files.cached).toBe(true);
    expect(vi.mocked(writeExposureHistorySet)).toHaveBeenCalledTimes(1);
  });

  it("returns 500 and no URLs when writing the set fails", async () => {
    failWrite.on = true;
    const r = await call({ tickers: ["NVDA"] });
    expect(r.status).toBe(500);
    expect(r.body.files).toBeUndefined();
  });

  it("returns 422 (not billed) when nothing has history", async () => {
    const { status, body } = await call({ tickers: ["NEWCO", "NOPE"] });
    expect(status).toBe(422);
    expect(billed.count).toBeNull();
    expect(body.dropped).toHaveLength(2);
  });

  it("rejects an empty or oversized ticker list", async () => {
    expect((await call({ tickers: [] })).status).toBe(400);
    expect((await call({ tickers: Array.from({ length: 1001 }, (_, i) => `T${i}`) })).status).toBe(400);
  });

  it("reads from the served-history start and says so when the requested start is earlier", async () => {
    const { status, body } = await call({ tickers: ["NVDA"], start: "2006-01-01" });
    expect(status).toBe(200);
    expect(panelCalls[0]!.start).toBe("2010-12-08");
    expect(body.history_available_from).toMatchObject({
      l1_mkt_hr: "2010-12-08",
      l3_res_er: "2011-12-07",
      lstar_level: "2013-01-01",
    });
    expect(body.warnings.map((w: any) => [w.code, w.available_from])).toEqual([
      ["before_served_history", "2010-12-08"],
      ["before_served_history", "2011-12-07"],
      ["before_served_history", "2013-01-01"],
    ]);
  });

  it("defaults to the served-history start without warnings, and keeps a later start", async () => {
    const a = await call({ tickers: ["NVDA"] });
    expect(panelCalls[0]!.start).toBe("2010-12-08");
    expect(a.body.warnings).toEqual([]);
    const b = await call({ tickers: ["NVDA"], start: "2015-01-01" });
    expect(panelCalls[1]!.start).toBe("2015-01-01");
    expect(b.body.warnings).toEqual([]);
  });
});

it("reports a ticker refusal alongside history from the modelled name", async () => {
  const { status, body } = await call({ tickers: ["NVDA", "FB"] });
  expect(status).toBe(200);
  expect(body).toMatchObject({
    partial: true,
    dropped: [{
      ticker: "FB", reason: "ticker_reassigned",
      refusal: { current_holder: { symbol: "BW-BBG01VRMNFB1" } },
    }],
  });
});
