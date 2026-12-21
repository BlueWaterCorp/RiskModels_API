import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(),
}));
vi.mock("@/lib/dal/risk-engine-v3", () => ({
  resolveSymbolByTicker: vi.fn(async () => null),
  fetchTradingCalendar: vi.fn(async () => []),
}));

vi.mock("@/lib/supabase/auth-helper", () => ({ authenticateRequest: vi.fn() }));

import { NextRequest } from "next/server";
import { authenticateRequest } from "@/lib/supabase/auth-helper";
import { createAdminClient } from "@/lib/supabase/admin";
import { GET, OPTIONS } from "@/app/api/tickers/route";
import { searchTickers } from "@/lib/dal/ticker-search";

type Row = Record<string, unknown>;

/**
 * Real `symbols` rows (ticker, name, sector_etf, subsector_etf, metadata) read
 * from production Supabase on 2026-10-22. The registry key column is not
 * needed by these reads and is left out.
 */
const SYMBOLS: Row[] = [
  { ticker: "AAPL", name: "Apple Inc.", sector_etf: "XLK", subsector_etf: "RSPT", metadata: { is_delisted: false } },
  { ticker: "AMZN", name: "Amazon.com, Inc.", sector_etf: "XLY", subsector_etf: "XRT", metadata: { is_delisted: false } },
  { ticker: "GOOG", name: "Alphabet Inc. Class C", sector_etf: "XLC", subsector_etf: "FDN", metadata: { is_delisted: false } },
  { ticker: "META", name: "Meta Platforms Inc Class A", sector_etf: "XLC", subsector_etf: "FDN", metadata: { is_delisted: false } },
  { ticker: "MSFT", name: "Microsoft Corporation", sector_etf: "XLK", subsector_etf: "IGV", metadata: { is_delisted: false } },
  { ticker: "NVDA", name: "NVIDIA Corporation", sector_etf: "XLK", subsector_etf: "SMH", metadata: { is_delisted: false } },
  { ticker: "TSLA", name: "Tesla, Inc.", sector_etf: "XLY", subsector_etf: "CARZ", metadata: { is_delisted: false } },
  { ticker: "BKSY", name: "BlackSky Technology Inc Class A", sector_etf: "XLI", subsector_etf: "PPA", metadata: { is_delisted: false } },
  { ticker: "EQPT", name: "EquipmentShare.com Inc", sector_etf: "XLI", subsector_etf: "IYJ", metadata: { is_delisted: false } },
  { ticker: "PAY", name: "Paymentus Holdings, Inc Class A", sector_etf: "XLF", subsector_etf: "IYG", metadata: { is_delisted: false } },
  { ticker: "RYZ", name: "Ryerson Holding Corp", sector_etf: "XLB", subsector_etf: "XME", metadata: { is_delisted: false } },
  { ticker: "SUNB", name: "Sunbelt Rentals Holdings, Inc.", sector_etf: "XLI", subsector_etf: "IYJ", metadata: { is_delisted: false } },
  { ticker: "GLD", name: null, sector_etf: null, subsector_etf: null, metadata: {} },
];

/**
 * Real open security_master mirror rows for the same date: two open rows per
 * ticker (a warrant or a second identity), each carrying stale labels. A
 * ticker match on these returned whichever row came last, so the registry's
 * own labels must win wherever it has them.
 */
const MIRROR: Row[] = [
  { ticker: "BKSY", company_name: "BlackSky Technology Inc.", sector_etf: "XLK", subsector_etfs: '["IDGT"]', valid_to: null },
  { ticker: "BKSY", company_name: "BlackSky Technology Inc.", sector_etf: "XLK", subsector_etfs: '["IDGT"]', valid_to: null },
  { ticker: "PAY", company_name: "Paymentus Holdings, Inc.", sector_etf: "XLF", subsector_etfs: '["KIE"]', valid_to: null },
  { ticker: "PAY", company_name: "Paymentus Holdings, Inc.", sector_etf: "XLI", subsector_etfs: '["IYJ"]', valid_to: null },
  { ticker: "RYZ", company_name: "Ryerson Holding Corp", sector_etf: "XLY", subsector_etfs: '["XRT"]', valid_to: null },
  { ticker: "SUNB", company_name: "Sunbelt Rentals Holdings, Inc.", sector_etf: "XLF", subsector_etfs: '["IYG"]', valid_to: null },
];

/** Tickers each security_master read asked for. */
let mirrorTickers: string[] = [];

function stubSupabase() {
  return {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let limit: number | null = null;

      const base = table === "symbols" ? SYMBOLS : table === "security_master" ? MIRROR : [];
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.in = (col: string, vs: unknown[]) => {
        if (table === "security_master" && col === "ticker") mirrorTickers.push(...(vs as string[]));
        filters.push((r) => vs.includes(r[col]));
        return q;
      };
      q.eq = (col: string, v: unknown) => {
        filters.push((r) => r[col] === v);
        return q;
      };
      q.is = () => q;
      q.ilike = () => q;
      q.or = (expr: string) => {
        // `ticker.ilike.%X%,name.ilike.%X%` → case-insensitive contains.
        const clauses = expr.split(",").map((c) => {
          const [col, , pat] = c.split(".");
          return { col, needle: pat.replace(/%/g, "").toUpperCase() };
        });
        filters.push((r) =>
          clauses.some(({ col, needle }) => String(r[col] ?? "").toUpperCase().includes(needle)),
        );
        return q;
      };
      q.order = () => q;
      q.limit = (n: number) => {
        limit = n;
        return q;
      };
      // Like the database: no read returns more than the row cap, whatever is asked.
      // `symbol` is the id column; the fixtures leave it out, so the ticker stands in.
      let after = "";
      q.gt = (_col: string, v: string) => {
        after = v;
        return q;
      };
      const rows = () => {
        const out = base
          .filter((r) => filters.every((f) => f(r)))
          .map((r) => ({ ...r, symbol: (r.symbol ?? r.ticker) as string }))
          .sort((a, b) => (a.symbol < b.symbol ? -1 : 1))
          .filter((r) => r.symbol > after);
        return out.slice(0, Math.min(limit ?? Infinity, rowCap));
      };
      q.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null });
      (q as { then?: unknown }).then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(
          failTable === table && (table !== "symbols" || after)
            ? { data: null, error: { message: "timeout" } }
            : { data: rows(), error: null },
        ).then(resolve);
      return q;
    },
  };
}

let rowCap = 10_000;
let failTable: string | null = null;

beforeEach(() => {
  rowCap = 10_000;
  failTable = null;
  mirrorTickers = [];
  vi.mocked(createAdminClient).mockClear().mockReturnValue(stubSupabase() as never);
  vi.mocked(authenticateRequest).mockReset().mockResolvedValue({ user: { id: "u1" }, error: null } as never);
});

describe("GET /api/tickers access", () => {
  const get = (q: string) => GET(new NextRequest(`http://test/api/tickers${q}`));
  const refuse = () =>
    vi.mocked(authenticateRequest).mockResolvedValue({ user: null, error: "No valid authentication method found" });

  it.each(["?include_metadata=true", "?array=ticker&include_metadata=true", "?search=&include_metadata=true", "?mag7=1&include_metadata=true"])(
    "the whole universe with metadata is refused without a key: %s",
    async (q) => {
      refuse();
      const res = await get(q);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("Unauthorized");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(createAdminClient).not.toHaveBeenCalled();
    },
  );

  it("a keyed answer is never stored in a shared cache", async () => {
    const res = await get("?include_metadata=true");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it.each<Record<string, string>>([
    { "X-API-Key": "rm_user_x" },
    { Authorization: "bearer rm_user_x" },
    { Authorization: "Bearer rm_user_x" },
  ])(
    "passes the key on from any accepted header: %o",
    async (headers) => {
      await GET(new NextRequest("http://test/api/tickers?include_metadata=true", { headers }));
      const sent = vi.mocked(authenticateRequest).mock.calls[0]![0];
      expect(sent.headers.get("authorization")).toBe("Bearer rm_user_x");
    },
  );

  it("a rate-limited key gets 429, not a bad-key answer", async () => {
    vi.mocked(authenticateRequest).mockResolvedValue({ user: null, error: "Rate limit exceeded. Try again at 2026-12-21T06:00:00.000Z" });
    const res = await get("?include_metadata=true");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
  });

  it("another site may send its key", async () => {
    const res = await OPTIONS();
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  });

  it.each(["", "?mag7=true", "?mag7=true&include_metadata=true", "?search=NVDA&include_metadata=true"])(
    "stays open without a key: %s",
    async (q) => {
      refuse();
      const res = await get(q);
      expect(res.status).toBe(200);
      expect(authenticateRequest).not.toHaveBeenCalled();
    },
  );
});

describe("GET /api/tickers full list", () => {
  it.each(["", "?include_metadata=true"])("reads past the database's row cap: %s", async (q) => {
    rowCap = 3;
    const body = await (await GET(new NextRequest(`http://test/api/tickers${q}`))).json();
    expect(body.tickers).toEqual(SYMBOLS.map((r) => r.ticker as string).sort());
    if (q) expect(Object.keys(body.metadata).sort()).toEqual(body.tickers);
  });

  it.each(["", "?include_metadata=true"])("omits blocked catalogue pairs: %s", async (q) => {
    SYMBOLS.push(
      { ticker: "ARTC", symbol: "BW-C0001005010", name: "Wrong company" },
      { ticker: "PAAC", symbol: "test-servable-paac", name: "Valid company" },
    );
    try {
      const body = await (await GET(new NextRequest(`http://test/api/tickers${q}`))).json();
      expect(body.tickers).not.toContain("ARTC");
      expect(body.tickers).toContain("PAAC");
      if (q) {
        expect(body.metadata).not.toHaveProperty("ARTC");
        expect(body.metadata.PAAC).toEqual({ name: "Valid company" });
      }
    } finally {
      SYMBOLS.splice(-2);
    }
  });

  it("a failed page is an error, not a shorter list", async () => {
    rowCap = 3;
    failTable = "symbols";
    const res = await GET(new NextRequest("http://test/api/tickers"));
    expect(res.status).toBe(500);
  });

  it("a failed name lookup is an error for the full list, not a ticker shown as a name", async () => {
    failTable = "security_master";
    const res = await GET(new NextRequest("http://test/api/tickers?include_metadata=true"));
    expect(res.status).toBe(500);
  });
});

describe("GET /api/tickers?include_metadata=true", () => {
  it("labels every ticker from its own symbols row, not from the mirror", async () => {
    const res = await GET(new NextRequest("http://test/api/tickers?include_metadata=true"));
    const body = await res.json();
    // Only a registry row with no name (GLD) goes to the mirror, and only for a name.
    expect(mirrorTickers).toEqual(["GLD"]);
    expect(body.tickers).toHaveLength(SYMBOLS.length);
    expect(body.metadata.PAY).toEqual({
      name: "Paymentus Holdings, Inc Class A",
      sector_etf: "XLF",
      subsector_etf: "IYG",
    });
    expect(body.metadata.BKSY).toEqual({
      name: "BlackSky Technology Inc Class A",
      sector_etf: "XLI",
      subsector_etf: "PPA",
    });
    // subsector_etf is a plain ETF ticker, as OPENAPI_SPEC.yaml declares.
    for (const m of Object.values(body.metadata) as { subsector_etf?: string }[]) {
      if (m.subsector_etf !== undefined) expect(m.subsector_etf).toMatch(/^[A-Z]+$/);
    }
    expect(body.metadata.GLD).toEqual({ name: "GLD" });
  });

  it("mag7 metadata comes from the same columns", async () => {
    const res = await GET(new NextRequest("http://test/api/tickers?mag7=true&include_metadata=true"));
    const body = await res.json();
    expect(mirrorTickers).toEqual([]);
    expect(body.tickers).toEqual(["AAPL", "MSFT", "GOOG", "AMZN", "NVDA", "META", "TSLA"]);
    expect(Object.keys(body.metadata).sort()).toEqual([...body.tickers].sort());
    for (const ticker of body.tickers) {
      expect(body.metadata[ticker]).toBeDefined();
      expect(body.metadata[ticker].name).toBeTruthy();
    }
    expect(body.metadata.NVDA).toEqual({
      name: "NVIDIA Corporation",
      sector_etf: "XLK",
      subsector_etf: "SMH",
    });
  });
});

describe("searchTickers", () => {
  it("matches company names on symbols.name and returns its sector ETF", async () => {
    const rows = await searchTickers("ryerson");
    expect(mirrorTickers).toEqual([]);
    expect(rows).toEqual([
      { symbol: "RYZ", ticker: "RYZ", name: "Ryerson Holding Corp", sector: "XLB" },
    ]);
  });

  it("labels a ticker with duplicate open mirror rows from its registry row", async () => {
    const rows = await searchTickers("SUNB");
    expect(rows[0]).toEqual({
      symbol: "SUNB",
      ticker: "SUNB",
      name: "Sunbelt Rentals Holdings, Inc.",
      sector: "XLI",
    });
  });
});
