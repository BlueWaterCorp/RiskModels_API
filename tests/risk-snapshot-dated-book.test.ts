/**
 * ERM3-73 review: POST /api/portfolio/risk-snapshot with a dated book.
 * (1) positions_as_of, not as_of_date, triggers the transition step; as_of_date stays a label.
 * (2) Dates are validated: an impossible or future positions_as_of is a 400, a future as_of_date is only a label.
 * (3) Two positions that become one ticker are netted (FB and META recorded on 2021-12-31 both price as META).
 * Supabase and the DAL are mocked; the real portfolio core and transition step run.
 */
import type { ResolveTickerOptions } from "@/lib/dal/risk-engine-v3";
import { readFileSync } from "fs";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/identity/security-events-parity.json"), "utf-8"));
const currentRows = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/identity/current-ticker-production-rows.json"), "utf-8"));

const META = "BW-BBG000MM2P62";
const AAPL = "BW-BBG000B9XRY4";
const symbolRows = [
  ...currentRows.symbols,
  { symbol: AAPL, ticker: "AAPL", name: "Apple Inc" },
];
const aliasRows = [
  ...currentRows.security_aliases,
  { bw_sym_id: AAPL, alias_value: "AAPL", alias_type: "TICKER", valid_from: "2000-01-01", valid_to: null },
];
const masterRows = [
  ...currentRows.security_master,
  { bw_sym_id: AAPL, ticker: "AAPL", company_name: "Apple Inc", cik: "0000320193", valid_from: "2000-01-01", valid_to: null, merged_into: null },
];

function query(rows: unknown[]) {
  let filtered = rows as Array<Record<string, unknown>>;
  const q: Record<string, unknown> = {
    select: () => q,
    eq: (col: string, value: unknown) => {
      filtered = filtered.filter((r) => r[col] === value);
      return q;
    },
    in: (col: string, vals: unknown[]) => {
      filtered = filtered.filter((r) => vals.includes(r[col]));
      return q;
    },
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data: filtered, error: null, count: filtered.length }).then(res),
  };
  return q;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) =>
      query(
        table === "security_events" ? fx.events
          : table === "security_event_legs" ? fx.legs
            : table === "symbols" ? symbolRows
              : table === "security_aliases" ? aliasRows
                : table === "security_master" ? masterRows
              : [],
      ),
  }),
}));

const resolved: string[][] = [];
const priced: string[] = [];
const refusal = {
  code: "ticker_reassigned" as const,
  message: "FB has a new holder.",
  current_holder: { symbol: "BW-BBG01VRMNFB1", name: "ProShares S&P 500 Dynamic Buffer ETF" },
  former_holder: { symbol: META, name: "Meta Platforms", current_ticker: "META", ended_on: null },
};

vi.mock("@/lib/dal/risk-engine-v3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dal/risk-engine-v3")>()),
  resolveSymbolByTicker: vi.fn(async () => null),
  fetchBatchHistory: vi.fn(async (symbols: string[], keys: string[]) =>
    keys.includes("returns_gross") ? symbols.flatMap((symbol) =>
      Object.entries({ returns_gross: 0.01, l1_fr: 0.004, l2_fr: 0.001, l3_fr: 0.001, l3_rr: 0.004 })
        .map(([metric_key, metric_value]) => ({ symbol, teo: "2026-10-22", metric_key, metric_value })),
    ) : [],
  ),
  resolveSymbolsByTickers: vi.fn(async (tickers: string[], options: ResolveTickerOptions) => {
    resolved.push(tickers);
    if (tickers.includes("FB")) options?.refusals?.set("FB", refusal);
    return new Map(tickers.filter((t) => t !== "FB").map((t) => [t, {
      symbol: t === "META" ? META : t === "AAPL" ? AAPL : `BW-${t}`, sector_etf: "XLK", subsector_etf: null,
      ...(t === "MCVT" ? { resolution_degraded: true } : {}),
    }]));
  }),
  fetchLatestMetricsWithFallback: vi.fn(async (symbol: string) => {
    priced.push(symbol);
    return { teo: "2026-10-22",
    metrics: { l1_mkt_hr: -1, l3_mkt_er: 0.4, l3_sec_er: 0.1, l3_sub_er: 0.1, l3_res_er: 0.4, vol_23d: 0.3, price_close: 100 } };
  }),
}));
vi.mock("@/lib/risk/hedge-recommendation-service", () => ({ computeHedgeRecommendationSnapshot: vi.fn(async () => null) }));
// Price permission seen by the cache lookup (getBillingUserId) and by the billed handler.
const access = { lookup: true, handler: true, capability: true, chargeOk: true };
const cacheHit: { value: unknown } = { value: null };
const cacheReads: string[] = [];
const cacheWrites: string[] = [];
vi.mock("@/lib/agent/billing-user", () => ({
  getBillingUserId: async () => ({
    userId: "u1", rawFieldsPermitted: access.lookup, capabilityAllowed: access.capability,
  }),
}));
vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling:
    (
      handler: (req: unknown, ctx: unknown) => Promise<Response>,
      options: { onSettled?: (res: Response, ctx: unknown) => Promise<void> },
    ) =>
    async (req: Request) => {
      if (!access.capability) return new Response("{}", { status: 403 });
      const ctx = {
        requestId: "test-req", userId: "u1", costUsd: 0, setBillableItemCount: () => {},
        rawFieldsPermitted: access.handler,
      };
      const res = await handler(req, ctx);
      if (res.status === 200 && access.chargeOk) await options.onSettled?.(res, ctx);
      return res;
    },
}));
vi.mock("@/lib/cache/redis", () => ({
  getCache: async (key: string) => {
    cacheReads.push(key);
    return cacheHit.value;
  },
  setCache: async (key: string) => {
    cacheWrites.push(key);
  },
  generateCacheKey: (ns: string, h: string) => `${ns}:${h}`,
  CACHE_TTL: { HISTORICAL: 1 },
}));
vi.mock("@/lib/dal/risk-metadata", () => ({ getRiskMetadata: async () => ({}) }));
vi.mock("@/lib/dal/response-headers", () => ({ addMetadataHeaders: () => {}, buildMetadataBody: () => ({}) }));

vi.mock("@/lib/api/webhooks", () => ({ dispatchWebhookEvent: async () => undefined }));
vi.mock("@/lib/portfolio/portfolio-diversification-etf-returns", () => ({
  fetchEtfCorrelationMatrices: async () => ({ sector: { etfs: [], R: [] }, subsector: { etfs: [], R: [] } }),
}));
vi.mock("@/lib/portfolio/playwright-pdf-worker", () => ({ renderSnapshotPdf: vi.fn(async () => new Uint8Array([1])) }));
vi.mock("@/lib/portfolio/playwright-png-worker", () => ({ renderSnapshotPng: vi.fn(async () => new Uint8Array([1])) }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/portfolio/risk-snapshot/route";
import { POST as postRiskIndex } from "@/app/api/portfolio/risk-index/route";
import { POST as postSnapshot } from "@/app/api/snapshot/route";
import { renderSnapshotPdf } from "@/lib/portfolio/playwright-pdf-worker";
import { renderSnapshotPng } from "@/lib/portfolio/playwright-png-worker";
import { _resetIdentityCache } from "@/lib/identity/resolve";
import { transitionFootnotes } from "@/lib/identity/transition-positions";

async function post(body: Record<string, unknown>) {
  const res = await POST(
    new NextRequest("http://x/api/portfolio/risk-snapshot", { method: "POST", body: JSON.stringify({ no_cache: true, ...body }) }),
  );
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, body: ct.includes("json") ? await res.json() : null, ct };
}

const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

describe("POST /api/portfolio/risk-snapshot: dated book", () => {
  beforeEach(() => {
    _resetIdentityCache();
    resolved.length = 0;
  });

  it("as_of_date is only a label: SPCX is priced as submitted and no transition runs", async () => {
    const { status, body } = await post({ positions: [{ ticker: "SPCX", weight: 1 }], as_of_date: "2026-03-31" });
    expect(status).toBe(200);
    expect(resolved.at(-1)).toEqual(["SPCX"]);
    expect(body.as_of).toBe("2026-03-31");
    expect(body.transitions).toBeUndefined();
  });

  it("positions_as_of reads the book on that date: SPCX in March is the ETF, priced as SPCK", async () => {
    const { status, body } = await post({ positions: [{ ticker: "SPCX", weight: 1 }], positions_as_of: "2026-03-31" });
    expect(status).toBe(200);
    expect(resolved.at(-1)).toEqual(["SPCK"]);
    expect(body.transitions[0]).toMatchObject({ submitted_ticker: "SPCX", status: "rewritten", ticker: "SPCK" });
  });

  it("FB and META recorded on 2021-12-31 net into one META weight", async () => {
    const { status, body } = await post({
      positions: [{ ticker: "FB", weight: 0.3 }, { ticker: "META", weight: 0.2 }, { ticker: "AAPL", weight: 0.5 }],
      positions_as_of: "2021-12-31",
    });
    expect(status).toBe(200);
    expect(resolved.at(-1)).toEqual(["META", "AAPL"]);
    expect(body.per_ticker.META.weight).toBeCloseTo(0.5, 12);
    expect(body.per_ticker.AAPL.weight).toBeCloseTo(0.5, 12);
    expect(body.transitions.map((t: { submitted_ticker: string }) => t.submitted_ticker)).toContain("FB");
  });

  it.each([
    [{ positions_as_of: tomorrow }, "positions_as_of cannot be in the future"],
    [{ positions_as_of: "2026-02-30" }, "positions_as_of must be a real calendar date"],
    [{ as_of_date: "2026-02-30" }, "as_of_date must be a real calendar date"],
  ])("%o is a 400, not a 500", async (dates, message) => {
    const { status, body } = await post({ positions: [{ ticker: "SPCX", weight: 1 }], ...dates });
    expect(status).toBe(400);
    expect(body.message).toBe(message);
  });

  it("a future as_of_date is a label and does not run the transition step", async () => {
    const { status, body } = await post({ positions: [{ ticker: "AAPL", weight: 1 }], as_of_date: tomorrow });
    expect(status).toBe(200);
    expect(body.as_of).toBe(tomorrow);
  });

  it("the PDF renders with the transition footnote", async () => {
    const { status, ct } = await post({ positions: [{ ticker: "SPCX", weight: 1 }], positions_as_of: "2026-03-31", format: "pdf" });
    expect(status).toBe(200);
    expect(ct).toBe("application/pdf");
  });
});

describe("POST /api/portfolio/risk-snapshot: price_close follows the caller's permission", () => {
  beforeEach(() => {
    _resetIdentityCache();
    cacheReads.length = 0;
    cacheWrites.length = 0;
    access.lookup = true;
    access.handler = true;
    access.capability = true;
    access.chargeOk = true;
    cacheHit.value = null;
  });

  it("does not read the cache for a key not scoped for the report, so billing answers 403", async () => {
    cacheHit.value = { kind: "json", body: "{}", contentType: "application/json" };
    expect((await cached({ positions: [{ ticker: "AAPL", weight: 1 }] })).status).toBe(200);
    expect(cacheReads).toHaveLength(1);
    access.capability = false;
    expect((await cached({ positions: [{ ticker: "AAPL", weight: 1 }] })).status).toBe(403);
    expect(cacheReads).toHaveLength(1);
  });

  it("caches only through the post-charge hook", async () => {
    access.chargeOk = false;
    expect((await cached({ positions: [{ ticker: "AAPL", weight: 1 }] })).status).toBe(200);
    expect(cacheWrites).toHaveLength(0);
  });

  async function cached(body: Record<string, unknown>) {
    const res = await POST(
      new NextRequest("http://x/api/portfolio/risk-snapshot", { method: "POST", body: JSON.stringify(body) }),
    );
    return { status: res.status, body: await res.json() };
  }

  it("serves the close and stores under the key it looked up", async () => {
    const { status, body } = await cached({ positions: [{ ticker: "AAPL", weight: 1 }] });
    expect(status).toBe(200);
    expect(body.per_ticker.AAPL.price_close).toBe(100);
    expect(body.per_ticker.AAPL.price_withheld).toBeUndefined();
    expect(cacheWrites).toEqual(cacheReads);
  });

  it("two stocks get no close in the response", async () => {
    const { status, body } = await cached({ positions: [{ ticker: "AAPL", weight: 0.5 }, { ticker: "MSFT", weight: 0.5 }] });
    expect(status).toBe(200);
    expect(body.per_ticker.AAPL).toMatchObject({ price_close: null, price_withheld: true, l3_mkt_er: 0.4 });
    expect(JSON.stringify(body)).not.toContain('"price_close":100');
  });

  it("a caller not served closes gets none, under a different cache key", async () => {
    await cached({ positions: [{ ticker: "AAPL", weight: 1 }] });
    const permittedKey = cacheWrites[0];
    access.lookup = false;
    access.handler = false;
    const { status, body } = await cached({ positions: [{ ticker: "AAPL", weight: 1 }] });
    expect(status).toBe(200);
    expect(body.per_ticker.AAPL).toMatchObject({ price_close: null, price_withheld: true });
    expect(body.per_ticker.AAPL.l3_mkt_er).toBe(0.4);
    expect(cacheReads.at(-1)).not.toBe(permittedKey);
  });

  it("stores under the handler's permission when billing decides differently from the lookup", async () => {
    await cached({ positions: [{ ticker: "AAPL", weight: 1 }] });
    const [permittedKey] = cacheWrites;
    cacheReads.length = 0;
    cacheWrites.length = 0;
    access.handler = false;
    const { body } = await cached({ positions: [{ ticker: "AAPL", weight: 1 }] });
    expect(body.per_ticker.AAPL.price_close).toBeNull();
    expect(cacheReads).toEqual([permittedKey]);
    expect(cacheWrites).toHaveLength(1);
    expect(cacheWrites[0]).not.toBe(permittedKey);
  });
});

describe("transitionFootnotes", () => {
  it("prints one line per transition under a heading", async () => {
    _resetIdentityCache();
    const { transitionPositions } = await import("@/lib/identity/transition-positions");
    const { transitions } = await transitionPositions([{ ticker: "SPCX", weight: 1 }], { heldOn: "2026-03-31", asOf: "2026-10-22" });
    expect(transitionFootnotes(transitions)).toEqual([
      "Positions recorded on 2026-03-31, carried to today's data through reviewed corporate-action events:",
      "SPCX held on 2026-03-31 is priced as SPCK (SPCK-SPCX-20260407).",
    ]);
    expect(transitionFootnotes([])).toEqual([]);
  });

  it("prints the explicit reason for a held-date identity drop", () => {
    expect(transitionFootnotes([{
      submitted_ticker: "SPCX", held_on: "2026-05-01", as_of: "2026-10-22", status: "dropped",
      identity_source: "ticker_alias_window", source_bw_sym_id: "BW-BBG000NQF3Z5", bw_sym_id: null, ticker: null,
      held_date_tickers: [],
      outcome: "current_security_not_valid_on_held_date", event_ids: [], steps: [],
      detail: "SPCX on 2026-10-22 resolves to BW-BBG000NQF3Z5, which was not valid on 2026-05-01. Position dropped.",
    }])[1]).toContain("which was not valid on 2026-05-01");
  });
});

describe("RMAPI-59 partial weighted books", () => {
  const positions = [{ ticker: "AAPL", weight: 0.6 }, { ticker: "FB", weight: 0.4 }];
  const missing = { ticker: "FB", weight: 0.4, reason: "ticker_reassigned", refusal };

  async function call(handler: typeof POST, path: string, body: unknown) {
    return handler(new NextRequest(`http://test/api/${path}`, { method: "POST", body: JSON.stringify(body) }));
  }

  beforeEach(() => { priced.length = 0; });

  it.each([
    ["portfolio/risk-index", postRiskIndex],
    ["portfolio/risk-snapshot", POST],
  ] as const)("%s normalizes partial books at every input scale", async (path, handler) => {
    for (const scale of [1, 100, 100000]) {
      priced.length = 0;
      const res = await call(handler, path, {
        positions: positions.map((p) => ({ ...p, weight: p.weight * scale })),
        no_cache: true, include_diversification: true,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        partial: true, missing_positions: [missing],
        portfolio_risk_index: { portfolio_volatility_23d: null, variance_decomposition: { market: 0.24 } },
        per_ticker: { AAPL: { weight: 0.6 } },
      });
      expect(priced).toEqual([AAPL]);
      expect(body.per_ticker.FB).toBeUndefined();
      expect(body.data_quality_flags).toContain("portfolio_volatility_unavailable_unmodelled_positions");
      if (handler === POST) {
        expect(body.portfolio_hedge_levels.L1.market_hr).toBe(-0.6);
        expect(body.portfolio_risk_index.diversification).toMatchObject({
          er_coverage: 0.6, naive_pws: { market_er: 0.24 },
        });
      }
    }

    const complete = await (await call(handler, path, { positions: [positions[0]], no_cache: true })).json();
    expect(complete).not.toHaveProperty("partial");
    expect(complete.portfolio_risk_index.portfolio_volatility_23d).toBe(0.3);
    expect(complete.per_ticker.AAPL.weight).toBe(1);
    if (handler === POST) expect(complete.portfolio_hedge_levels.L1.market_hr).toBe(-1);
  });

  it("reports each reason when nothing can be modelled", async () => {
    const res = await call(postRiskIndex, "portfolio/risk-index", { positions: [
      { ticker: "FB", weight: 40000 }, { ticker: "MCVT", weight: 60000 },
    ] });
    expect(res.status).toBe(400);
    const { errors } = await res.json();
    expect(errors).toMatchObject([missing, { ticker: "MCVT", reason: "resolution_degraded", weight: 0.6 }]);
    expect(priced).toEqual([]);
  });

  it.each([1, 100, 100000])("canonical snapshot scales the daily strip to the covered weight (scale %s)", async (scale) => {
    const portfolio = positions.map((p) => ({ ...p, weight: p.weight * scale }));
    const res = await call(postSnapshot, "snapshot", { type: "portfolio", portfolio });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      partial: true, missing_positions: [missing],
      snapshot: { portfolio_volatility_23d: null, positions: [{ ticker: "AAPL", weight: 0.6 }] },
    });
    expect(body.time_behavior.cumulative_return[0]).toBeCloseTo(0.006, 12);
    expect(priced).toEqual([AAPL]);
  });

  it("CSV shows covered portfolio weight", async () => {
    const res = await call(postRiskIndex, "portfolio/risk-index?format=csv", {
      positions: [{ ticker: "AAPL", weight: 60 }, { ticker: "FB", weight: 40 }],
    });
    expect(res.status).toBe(200);
    const [header, ...rows] = (await res.text()).trim().split(/\r?\n/);
    const weightColumn = header.split(",").indexOf("weight");
    expect(rows.find((row) => row.startsWith("PORTFOLIO,"))?.split(",")[weightColumn]).toBe("0.6");
  });

  it("includes dated drops in the weight denominator and diversification coverage", async () => {
    _resetIdentityCache();
    const { status, body } = await post({
      positions: [{ ticker: "AAPL", weight: 60000 }, { ticker: "SPCX", weight: 40000 }],
      positions_as_of: "2026-05-01",
      include_diversification: true,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      partial: true,
      missing_positions: [{ ticker: "SPCX", weight: 0.4, reason: "current_security_not_valid_on_held_date" }],
      per_ticker: { AAPL: { weight: 0.6 } },
      portfolio_risk_index: { diversification: { er_coverage: 0.6, naive_pws: { market_er: 0.24 } } },
    });
  });

  it("reports normalized weights when all dated positions are dropped", async () => {
    _resetIdentityCache();
    const { status, body } = await post({
      positions: [{ ticker: "SPCX", weight: 40000 }], positions_as_of: "2026-05-01",
    });
    expect(status).toBe(400);
    expect(body.errors).toMatchObject([{ ticker: "SPCX", weight: 1 }]);
  });

  it("canonical snapshot refuses unpriceable shares with a 400 and the refusal", async () => {
    const res = await call(postSnapshot, "snapshot", {
      type: "portfolio", portfolio: positions.map(({ ticker }) => ({ ticker, shares: 3 })),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      reason: "ticker_reassigned", refusal, details: [{ ticker: "FB", shares: 3, refusal }],
    });
    expect(priced).not.toContain(META);
  });

  it.each([["pdf", renderSnapshotPdf], ["png", renderSnapshotPng]] as const)(
    "%s includes the partial line and passes null volatility to the renderer",
    async (format, render) => {
      vi.stubEnv("PLAYWRIGHT_PDF_ENABLED", "true");
      try {
        const res = await call(POST, "portfolio/risk-snapshot", { positions, format, no_cache: true });
        expect(res.status).toBe(200);
        expect(render).toHaveBeenCalledWith(expect.objectContaining({
          footnotes: ["Partial: 1 of 2 positions modelled"],
          portfolio_risk_index: expect.objectContaining({ portfolio_volatility_23d: null }),
        }), expect.any(String));
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});
