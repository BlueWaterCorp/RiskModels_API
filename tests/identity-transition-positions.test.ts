/**
 * ERM3-73 acceptance: dated books in POST /api/portfolio/exposure and the shared transition step.
 * The five reviewed fixtures (SPCX/SPCK, SOS, IXHL, NEXN, OIIM) run over the parity fixture's event rows,
 * with Supabase mocked; the registry rows say which ticker today's registry prices each security under.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/identity/security-events-parity.json"), "utf-8"));
const currentRows = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/identity/current-ticker-production-rows.json"), "utf-8"));

const ETF = "BW-BBG00YJ8L8T5";
const SPACEX = "BW-BBG000NQF3Z5";
const META = "BW-BBG000MM2P62";
const AAPL = "BW-BBG000B9XRY4";
const symbolRows = [
  ...currentRows.symbols,
  { symbol: AAPL, ticker: "AAPL", name: "Apple Inc" },
  { symbol: "BW-BBG00GCTC8Y9", ticker: "SOS", name: "SOS Ltd" },
  { symbol: "BW-BBG0125CL1D2", ticker: "IXHL", name: "Incannex Healthcare Inc." },
  { symbol: "BW-BBG0116Y22N3", ticker: "NEXN", name: "Nexxen International Ltd." },
];

const aliasRows = [
  ...currentRows.security_aliases,
  { bw_sym_id: AAPL, alias_value: "AAPL", alias_type: "TICKER", valid_from: "2000-01-01", valid_to: null },
];

const masterRows = [
  ...currentRows.security_master,
  { bw_sym_id: AAPL, ticker: "AAPL", company_name: "Apple Inc", cik: "0000320193", valid_from: "2000-01-01", valid_to: null, merged_into: null },
];
const queryCounts = new Map<string, number>();
const masterOrFilters: string[] = [];

let limitEvidenceReads = false;
let masterFailure: "short" | "error" | null = null;
let activeReads = 0;
let peakReads = 0;

function query(table: string, rows: unknown[]) {
  let filtered = rows as Array<Record<string, unknown>>;
  let bounded = true;
  let exact = false;
  const q: Record<string, unknown> = {
    select: (_columns: string, options?: { count: string }) => {
      exact = options?.count === "exact";
      return q;
    },
    eq: (col: string, value: unknown) => {
      filtered = filtered.filter((r) => r[col] === value);
      return q;
    },
    in: (col: string, vals: unknown[]) => {
      bounded &&= vals.length <= 100;
      filtered = filtered.filter((r) => vals.includes(r[col]));
      return q;
    },
    or: (filter: string) => {
      bounded = false;
      masterOrFilters.push(filter);
      return q;
    },
    then: async (res: (v: unknown) => unknown) => {
      const evidence = ["security_aliases", "symbols", "security_master"].includes(table);
      if (evidence) {
        peakReads = Math.max(peakReads, ++activeReads);
        await Promise.resolve();
        activeReads--;
      }
      if (limitEvidenceReads && evidence && !bounded) {
        return res({ data: null, error: { message: "URL too long" }, count: null });
      }
      if (table === "security_master" && masterFailure === "error") {
        return res({ data: null, error: { message: "read failed" }, count: null });
      }
      return res({
        data: table === "security_master" && masterFailure === "short" ? [] : filtered,
        error: null,
        count: exact ? filtered.length : null,
      });
    },
  };
  return q;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      queryCounts.set(table, (queryCounts.get(table) ?? 0) + 1);
      return query(table,
        table === "security_events" ? fx.events
          : table === "security_event_legs" ? fx.legs
            : table === "symbols" ? symbolRows
              : table === "security_aliases" ? aliasRows
                : table === "security_master" ? masterRows
              : [],
      );
    },
  }),
}));
vi.mock("@/lib/dal/risk-engine-v3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dal/risk-engine-v3")>()),
  resolveSymbolByTicker: vi.fn(async () => null),
}));

const seen: Array<Array<{ ticker: string; value: number }>> = [];
vi.mock("@/lib/portfolio/signed-exposure-data", () => ({
  asOfBeforeEarliest: () => null,
  computePortfolioExposure: vi.fn(async (positions: Array<{ ticker: string; value: number }>) => {
    seen.push(positions);
    return {
      book: { modelled_stocks: positions.length, direct_etfs: 0 },
      coverage: { input_gross_usd: positions.reduce((sum, p) => sum + Math.abs(p.value), 0), dropped: [] },
    };
  }),
}));
vi.mock("@/lib/agent/billing-middleware", () => ({
  withBilling:
    (handler: (req: unknown, ctx: unknown) => Promise<Response>) =>
    async (req: Request) =>
      handler(req, { requestId: "test-req", userId: "u1", costUsd: 0, setBillableItemCount: () => {} }),
}));
vi.mock("@/lib/dal/risk-metadata", () => ({ getRiskMetadata: async () => ({}) }));
vi.mock("@/lib/dal/response-headers", () => ({ addMetadataHeaders: () => {}, buildMetadataBody: () => ({}) }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/portfolio/exposure/route";
import { _resetIdentityCache } from "@/lib/identity/resolve";
import { transitionPositions } from "@/lib/identity/transition-positions";

// ticker, held_on, as_of, ticker priced, event id, exact ratio, instrument after
const FIXTURES: Array<[string, string, string, string, string, string, string]> = [
  ["SPCX", "2026-03-31", "2026-06-12", "SPCK", "SPCK-SPCX-20260407", "1/1", "The SPAC and New Issue ETF"],
  ["SOS", "2025-09-01", "2025-09-08", "SOS", "SOS-ADS-ORD-20250908", "1/1", "SOS Limited Class A ordinary share"],
  ["IXHL", "2023-11-01", "2023-11-30", "IXHL", "IXHL-ADS-COMMON-20231128", "1/4", "Incannex Healthcare Inc. Delaware common stock"],
  ["NEXN", "2025-02-13", "2025-02-18", "NEXN", "NEXN-ADR-ORD-20250218-V2", "1/1", "Nexxen International Ltd. ordinary share"],
  ["OIIM", "2005-11-24", "2005-11-28", "OIIM", "OIIM-ORD-ADS-20051128-V2", "1/1", "O2Micro International Limited ADS"],
];

async function post(body: unknown) {
  const res = await POST(new NextRequest("http://x/api/portfolio/exposure", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
}

const master = (bw_sym_id: string, ticker: string, company_name: string, cik: string, valid_from = "2000-01-01") =>
  ({ bw_sym_id, ticker, company_name, cik, valid_from, valid_to: null, merged_into: null });
const legacy = (bw_sym_id: string, alias_value: string, valid_from: string, valid_to: string | null) =>
  ({ bw_sym_id, alias_type: "LEGACY_TICKER", alias_value, valid_from, valid_to });
const THERIVA = master("BW-BBG000BV6QX8", "TOVX", "Theriva Biologics, Inc.", "0000894158");

it.each([false, true])("keeps TM in 2019: junk old-ticker records do not outweigh today's holder (mapping %s)", async (mapCurrentTickerToHeldDate) => {
  const toyota = "BW-BBG000BPH299";
  const answer = await transitionPositions([{ ticker: "TM", value: 100 }], {
    heldOn: "2019-01-02", asOf: "2026-12-21", mapCurrentTickerToHeldDate,
    preloaded: {
      events: [],
      evidence: {
        windows: [], symbols: [{ symbol: toyota, ticker: "TM", name: "Toyota" }],
        aliases: [legacy(toyota, "TM", "2006-01-03", null), legacy(THERIVA.bw_sym_id, "TM", "2012-03-12", "2022-10-12")],
        masters: [master(toyota, "TM", "TOYOTA MOTOR CORP/", "0001094517"), THERIVA],
      },
    },
  });
  expect(answer.positions).toEqual([{ ticker: "TM", value: 100 }]);
});

it.each([false, true])("drops LB in 2019 when the evidence is mixed and excludes today's holder (mapping %s)", async (mapCurrentTickerToHeldDate) => {
  const lBrands = "BW-BBG000BNGTQ7";
  const landBridge = "BW-BBG01N59HNH6";
  const answer = await transitionPositions([{ ticker: "LB", value: 100 }], {
    heldOn: "2019-01-02", asOf: "2026-12-21", mapCurrentTickerToHeldDate,
    preloaded: {
      events: [],
      evidence: {
        windows: [], symbols: [{ symbol: landBridge, ticker: "LB", name: "LandBridge" }],
        aliases: [legacy(lBrands, "LB", "2013-04-02", "2021-07-30"), legacy(THERIVA.bw_sym_id, "LB", "2012-03-12", "2022-10-12")],
        masters: [
          master(lBrands, "BBWI", "L Brands", "0000701985"), THERIVA,
          master(landBridge, "LB", "LandBridge", "0001995807", "2024-06-28"),
        ],
      },
    },
  });
  expect(answer.positions).toEqual([]);
  expect(answer.transitions[0]).toMatchObject({ status: "dropped", outcome: "held_identity_ambiguous" });
});

describe("LB's dated legacy ticker alias", () => {
  const lBrands = "BW-BBG000BNGTQ7";
  const landBridge = "BW-BBG01N59HNH6";
  const positions = [{ ticker: "LB", value: 100 }];

  function transition(mapCurrentTickerToHeldDate: boolean, heldCik: string | null, currentCik: string | null, hasCurrent = true) {
    return transitionPositions(positions, {
      heldOn: "2019-01-02", asOf: "2026-12-21", mapCurrentTickerToHeldDate,
      preloaded: {
        events: [],
        evidence: {
          windows: [],
          aliases: [{ bw_sym_id: lBrands, alias_value: "LB", alias_type: "LEGACY_TICKER", valid_from: "2013-04-02", valid_to: "2021-07-30" }],
          symbols: [
            { symbol: lBrands, ticker: "BBWI", name: "L Brands" },
            ...(hasCurrent ? [{ symbol: landBridge, ticker: "LB", name: "LandBridge" }] : []),
          ],
          masters: [
            { bw_sym_id: lBrands, ticker: "LB", company_name: "L Brands", cik: heldCik, valid_from: null, valid_to: "2021-08-03", merged_into: null },
            ...(hasCurrent ? [{ bw_sym_id: landBridge, ticker: "LB", company_name: "LandBridge", cik: currentCik, valid_from: "2024-06-28", valid_to: null, merged_into: null }] : []),
          ],
        },
      },
    });
  }

  it.each([false, true])("drops the resolved L Brands holding (current-to-held mapping %s)", async (map) => {
    const answer = await transition(map, "0000701985", "0001995807");
    expect(answer.positions).toEqual([]);
    expect(answer.transitions[0]).toMatchObject({
      status: "dropped", outcome: "held_security_differs_from_current_holder",
      source_bw_sym_id: lBrands, identity_source: "ticker_alias_window",
    });
    expect(answer.transitions[0].detail).toContain("L Brands");
    expect(answer.transitions[0].detail).toContain("BBWI");
    expect(answer.transitions[0].detail).toContain("LandBridge");
  });

  it.each([
    ["same CIK", "0000701985", "701985", true],
    ["missing held CIK", null, "0001995807", true],
    ["missing current CIK", "0000701985", null, true],
    ["no current holder", "0000701985", "0001995807", false],
  ] as const)("leaves the holding alone with %s", async (_case, heldCik, currentCik, hasCurrent) => {
    for (const map of [false, true]) {
      expect(await transition(map, heldCik, currentCik, hasCurrent)).toEqual({ positions, transitions: [] });
    }
  });
});

describe("dated identity evidence reads", () => {
  beforeEach(() => {
    _resetIdentityCache();
    limitEvidenceReads = true;
    peakReads = 0;
    return () => { limitEvidenceReads = false; masterFailure = null; };
  });

  it("uses bounded reads for 1000 tickers and their ids", async () => {
    const book = Array.from({ length: 1000 }, (_, i) => ({ ticker: `T${i}`, value: 1 }));
    const rows = book.map(({ ticker }) => ({
      bw_sym_id: `BW-${ticker}`, ticker, company_name: ticker, cik: null,
      valid_from: "2010-01-01", valid_to: null, merged_into: null,
    }));
    const nMasters = masterRows.length;
    const nSymbols = symbolRows.length;
    masterRows.push(...rows);
    symbolRows.push(...rows.map((r) => ({ symbol: r.bw_sym_id, ticker: r.ticker, name: r.company_name })));
    try {
      await expect(transitionPositions(book, { heldOn: "2019-01-02", asOf: "2026-12-21" }))
        .resolves.toEqual({ positions: book, transitions: [] });
      expect(peakReads).toBeGreaterThan(1);
      expect(peakReads).toBeLessThanOrEqual(6);
    } finally {
      masterRows.length = nMasters;
      symbolRows.length = nSymbols;
    }
  });

  it.each(["short", "error"] as const)("rejects a %s security_master chunk", async (failure) => {
    limitEvidenceReads = false;
    masterFailure = failure;
    await expect(transitionPositions([{ ticker: "AAPL", value: 1 }], { heldOn: "2019-01-02", asOf: "2026-12-21" }))
      .rejects.toThrow(failure === "short" ? /security_master.*incomplete/ : /security_master.*read failed/);
  });
});

describe("transitionPositions: the five reviewed fixtures", () => {
  beforeEach(() => {
    _resetIdentityCache();
    queryCounts.clear();
    masterOrFilters.length = 0;
  });

  it.each(FIXTURES)("%s held %s, priced %s", async (ticker, heldOn, asOf, priced, eventId, ratio, instrument) => {
    const { positions, transitions } = await transitionPositions([{ ticker, value: 1000 }], { heldOn, asOf });
    expect(positions).toEqual([{ ticker: priced, value: 1000 }]);
    expect(transitions).toHaveLength(1);
    const t = transitions[0];
    expect(t.status).toBe(priced === ticker ? "carried" : "rewritten");
    expect(t.event_ids).toEqual([eventId]);
    expect(t.steps.map((s) => [s.event_id, s.ratio, s.to_instrument])).toEqual([[eventId, ratio, instrument]]);
    expect(t.steps[0].source.url).toMatch(/^https:\/\/www\.sec\.gov\//);
  });

  it("a book recorded after the event is left alone", async () => {
    const r = await transitionPositions([{ ticker: "SOS", value: 5 }], { heldOn: "2025-10-01", asOf: "2026-10-01" });
    expect(r).toEqual({ positions: [{ ticker: "SOS", value: 5 }], transitions: [] });
  });

  it("tickers outside reviewed events pass through untouched", async () => {
    const r = await transitionPositions([{ ticker: "AAPL", value: 5 }], { heldOn: "2020-01-02", asOf: "2026-10-01" });
    expect(r).toEqual({ positions: [{ ticker: "AAPL", value: 5 }], transitions: [] });
  });

  it("loads identity evidence in batches for a multi-name dated book", async () => {
    await transitionPositions(
      [{ ticker: "META", value: 5 }, { ticker: "AAPL", value: 7 }],
      { heldOn: "2020-06-30", asOf: "2026-10-22" },
    );
    expect(Object.fromEntries(queryCounts)).toMatchObject({
      security_events: 1,
      security_event_legs: 1,
      security_aliases: 1,
      security_master: 2,
      symbols: 1,
    });
  });

  it("prices the certain security and returns every covering held-date label", async () => {
    const r = await transitionPositions([{ ticker: "META", value: 5 }], { heldOn: "2020-06-30", asOf: "2026-10-22" });
    expect(r.positions).toEqual([{ ticker: "META", value: 5 }]);
    expect(r.transitions[0]).toMatchObject({
      submitted_ticker: "META", status: "carried", outcome: "held",
      source_bw_sym_id: META, bw_sym_id: META, ticker: "META", held_date_tickers: ["FB", "META"],
    });
    expect(r.transitions[0].held_date_ticker).toBeUndefined();
  });

  it("matches main for a held-date-resolved ticker outside reviewed events", async () => {
    const r = await transitionPositions([{ ticker: "SQ", value: 5 }], { heldOn: "2024-06-30", asOf: "2026-10-22" });
    expect(r).toEqual({ positions: [{ ticker: "SQ", value: 5 }], transitions: [] });
  });

  it("drops a current ticker when its security did not yet exist on the held date", async () => {
    const r = await transitionPositions([{ ticker: "SPCX", value: 5 }], { heldOn: "2026-04-07", asOf: "2026-10-22" });
    expect(r.positions).toEqual([]);
    expect(r.transitions[0]).toMatchObject({
      submitted_ticker: "SPCX", status: "dropped", source_bw_sym_id: SPACEX,
      outcome: "current_security_not_valid_on_held_date", bw_sym_id: null, ticker: null,
    });
    expect(masterOrFilters).toEqual([]);
  });

  it("accepts the canonical current identity after its dated master row begins", async () => {
    const r = await transitionPositions([{ ticker: "SPCX", value: 5 }], { heldOn: "2026-06-13", asOf: "2026-10-22" });
    expect(r).toEqual({ positions: [{ ticker: "SPCX", value: 5 }], transitions: [] });
  });

  it("drops retired FB even though a later unrelated security carries the label", async () => {
    const r = await transitionPositions([{ ticker: "FB", value: 5 }], { heldOn: "2024-06-30", asOf: "2026-10-22" });
    expect(r.positions).toEqual([]);
    expect(r.transitions[0]).toMatchObject({ status: "dropped", outcome: "submitted_ticker_retired" });
  });

  it("a cash merger drops the position and says so", async () => {
    const r = await transitionPositions([{ ticker: "TWTR", value: 5 }, { ticker: "AAPL", value: 7 }], { heldOn: "2020-01-02", asOf: "2026-10-01" });
    expect(r.positions).toEqual([{ ticker: "AAPL", value: 7 }]);
    expect(r.transitions[0]).toMatchObject({ status: "dropped", outcome: "cashed_out", event_ids: ["TWTR-CASH-20221027"] });
  });

  it("a spin-off is not split without prices", async () => {
    const r = await transitionPositions([{ ticker: "GE", value: 9 }], { heldOn: "2022-06-01", asOf: "2023-06-01" });
    expect(r.positions).toEqual([{ ticker: "GE", value: 9 }]);
    expect(r.transitions[0].status).toBe("unsupported");
    expect(r.transitions[0].event_ids).toContain("GE-GEHC-20230103");
  });
});

describe("POST /api/portfolio/exposure with a dated book", () => {
  beforeEach(() => {
    _resetIdentityCache();
    seen.length = 0;
    queryCounts.clear();
  });

  it.each(FIXTURES)("%s held %s is priced as %s at as_of", async (ticker, heldOn, asOf, priced, eventId) => {
    const { status, body } = await post({ positions: [{ ticker, value: 1000 }], positions_as_of: heldOn, as_of: asOf });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual([{ ticker: priced, value: 1000 }]);
    expect(body.transitions[0].event_ids).toEqual([eventId]);
  });

  it("as_of alone reads the book on that date: SPCX in March is the ETF, priced as SPCK", async () => {
    const { body } = await post({ positions: [{ ticker: "SPCX", value: 10 }], as_of: "2026-03-31" });
    expect(seen.at(-1)).toEqual([{ ticker: "SPCK", value: 10 }]);
    expect(body.transitions[0]).toMatchObject({ status: "rewritten", source_bw_sym_id: ETF, event_ids: [] });
  });

  it.each([false, true])("keeps TM and drops LB with stale open aliases at a 2019 model date (explicit holding date %s)", async (explicit) => {
    const toyota = "BW-BBG000BPH299";
    const lBrands = "BW-BBG000BNGTQ7";
    const landBridge = "BW-BBG01N59HNH6";
    symbolRows.push({ symbol: toyota, ticker: "TM", name: "Toyota" }, { symbol: landBridge, ticker: "LB", name: "LandBridge" });
    aliasRows.push(
      legacy(toyota, "TM", "2006-01-03", null),
      legacy(THERIVA.bw_sym_id, "TM", "2012-03-12", null),
      legacy(lBrands, "LB", "2013-04-02", null),
    );
    masterRows.push(master(toyota, "TM", "TOYOTA MOTOR CORP/", "0001094517"), THERIVA, master(lBrands, "BBWI", "L Brands", "0000701985"),
      master(landBridge, "LB", "LandBridge", "0001995807", "2024-06-28"));
    try {
      const { status, body } = await post({
        positions: [{ ticker: "TM", value: 60 }, { ticker: "LB", value: -40 }],
        as_of: "2019-01-02",
        ...(explicit ? { positions_as_of: "2019-01-02" } : {}),
      });
      expect(status).toBe(200);
      expect(seen.at(-1)).toEqual([{ ticker: "TM", value: 60 }]);
      expect(body.transitions).toContainEqual(expect.objectContaining({
        submitted_ticker: "LB", outcome: "held_security_differs_from_current_holder", as_of: "2019-01-02",
      }));
    } finally {
      symbolRows.splice(-2);
      aliasRows.splice(-3);
      masterRows.splice(-4);
    }
  });

  it.each([false, true])("keeps LB in 2025, after LandBridge took it, despite an unclosed L Brands alias (explicit holding date %s)", async (explicit) => {
    const lBrands = "BW-BBG000BNGTQ7";
    const landBridge = "BW-BBG01N59HNH6";
    symbolRows.push({ symbol: landBridge, ticker: "LB", name: "LandBridge" });
    aliasRows.push(legacy(lBrands, "LB", "2013-04-02", null));
    masterRows.push(master(lBrands, "BBWI", "L Brands", "0000701985"), master(landBridge, "LB", "LandBridge", "0001995807", "2024-06-28"));
    try {
      const { status } = await post({
        positions: [{ ticker: "LB", value: -40 }], as_of: "2025-01-02",
        ...(explicit ? { positions_as_of: "2025-01-02" } : {}),
      });
      expect(status).toBe(200);
      expect(seen.at(-1)).toEqual([{ ticker: "LB", value: -40 }]);
    } finally {
      symbolRows.splice(-1);
      aliasRows.splice(-1);
      masterRows.splice(-2);
    }
  });

  it("positions_as_of prices META as the certain security despite overlapping held-date labels", async () => {
    const { status, body } = await post({
      positions: [{ ticker: "META", value: 10 }], positions_as_of: "2020-06-30", as_of: "2026-10-22",
    });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual([{ ticker: "META", value: 10 }]);
    expect(body.transitions[0]).toMatchObject({
      status: "carried", outcome: "held", bw_sym_id: META, ticker: "META", held_date_tickers: ["FB", "META"],
    });
  });

  it("no dates: the book is today's and no transition runs", async () => {
    const { body } = await post({ positions: [{ ticker: "SPCX", value: 10 }] });
    expect(seen.at(-1)).toEqual([{ ticker: "SPCX", value: 10 }]);
    expect(body.transitions).toBeUndefined();
  });

  it("positions_as_of after as_of is a 400", async () => {
    const { status } = await post({ positions: [{ ticker: "SOS", value: 1 }], positions_as_of: "2025-10-01", as_of: "2025-09-01" });
    expect(status).toBe(400);
  });

  it("a book that is all cash by as_of is a 422 with the transitions", async () => {
    const { status, body } = await post({ positions: [{ ticker: "TWTR", value: 1 }], positions_as_of: "2020-01-02", as_of: "2024-01-02" });
    expect(status).toBe(422);
    expect(body.transitions[0].status).toBe("dropped");
  });

  it("a ticker whose current security was not listed on positions_as_of is a 422 with an explicit transition reason", async () => {
    const { status, body } = await post({
      positions: [{ ticker: "SPCX", value: 1 }], positions_as_of: "2026-05-01", as_of: "2026-10-22",
    });
    expect(status).toBe(422);
    expect(body.dropped).toEqual([expect.objectContaining({
      ticker: "SPCX", value_usd: 1, reason: "current_security_not_valid_on_held_date",
    })]);
    expect(body.coverage).toMatchObject({ input_gross_usd: 1, dropped: body.dropped });
    expect(body.transitions[0]).toMatchObject({ status: "dropped", outcome: "current_security_not_valid_on_held_date" });
  });

  it("keeps transition drops and their dollars in successful-response coverage", async () => {
    const { status, body } = await post({
      positions: [{ ticker: "AAPL", value: 9 }, { ticker: "SPCX", value: -4 }],
      positions_as_of: "2026-05-01",
      as_of: "2026-10-22",
    });
    expect(status).toBe(200);
    expect(seen.at(-1)).toEqual([{ ticker: "AAPL", value: 9 }]);
    expect(body.coverage.input_gross_usd).toBe(13);
    expect(body.coverage.dropped).toEqual([expect.objectContaining({
      ticker: "SPCX", value_usd: -4, reason: "current_security_not_valid_on_held_date",
    })]);
  });
});
