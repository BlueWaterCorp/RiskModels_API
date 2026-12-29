import { createCipheriv, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const chartMonths = vi.hoisted(() => ({ rows: [] as { teo: string; weight_sum: number }[] }));
vi.mock("@/lib/dal/funds-zarr-reader", () => ({ readFundPortfolioSeries: vi.fn(async () => chartMonths.rows) }));
vi.mock("@/lib/artifacts/gcp-id-token", () => ({ authorizationHeaderForCloudRun: vi.fn(async () => undefined) }));

import { isFundRenderHeld, renderArtifact } from "@/lib/artifacts/render-client";
import type { FundLatestRow, FundRow } from "@/lib/dal/funds-engine";
import {
  type FundHistoryHolds,
  fundWithheldError,
  hasHeldHistory,
  isAllWithheld,
  isAnyReturnHeld,
  isDataWithheld,
  isBookHeld,
  isHedgeHeld,
  isNetWeightHeld,
  isReturnHeld,
  isStyleYearHeld,
  monthsBefore,
  openHolds,
  setFundHistoryHoldsForTest,
  withholdFundRows,
  withholdLatest,
  withholdRanks,
  withholdRegistry,
  withholdStyleRows,
} from "@/lib/funds/history-holds";
import fundRow from "./fixtures/funds/fund.json";
import latestRow from "./fixtures/funds/funds_latest.json";

const ID = "BW-FUND-TEST";
const HOLDS: FundHistoryHolds = {
  funds: { [ID]: { b: [["2010-05-31", "2010-08-31"]], a: [["2010-07-30", "2010-11-05"]] } },
  styles: { "large-growth": [2005, 2009] },
};

beforeEach(() => setFundHistoryHoldsForTest(HOLDS));
afterEach(() => {
  setFundHistoryHoldsForTest(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("date rules", () => {
  it("holds a book from its own date until the next book's", () => {
    expect(["2010-05-30", "2010-05-31", "2010-07-31", "2010-08-31"].map((d) => isBookHeld(ID, d))).toEqual([false, true, true, false]);
  });

  it("holds returns from the day after the book up to the next book's date", () => {
    expect(["2010-05-31", "2010-06-01", "2010-08-31", "2010-09-01"].map((d) => isReturnHeld(ID, d))).toEqual([false, true, true, false]);
  });

  it("uses the filing dates on the available_at clock", () => {
    expect(["2010-07-30", "2010-08-02", "2010-11-05", "2010-11-08"].map((d) => isReturnHeld(ID, d, "available_at"))).toEqual([
      false, true, true, false,
    ]);
  });

  it("limits the filing clock for every fund without touching any other figure", () => {
    const OTHER = "BW-FUND-OTHER";
    setFundHistoryHoldsForTest({ ...HOLDS, filingClock: { lastServed: "2026-06-30", funds: { [OTHER]: [["2020-05-28", "2020-08-27"]] } } });
    const at = (id: string, d: string) => [isReturnHeld(id, d, "available_at"), isReturnHeld(id, d)];
    expect(at(OTHER, "2026-06-30")).toEqual([false, false]);
    expect(at(OTHER, "2026-07-01")).toEqual([true, false]);
    expect(["2020-05-28", "2020-05-29", "2020-08-27", "2020-08-28"].map((d) => at(OTHER, d))).toEqual([
      [false, false], [true, false], [true, false], [false, false],
    ]);
    expect(at(ID, "2010-08-02")).toEqual([true, true]);
    expect(hasHeldHistory(OTHER)).toBe(false);
    const latest = { ...latestRow, bw_fund_id: OTHER } as unknown as FundLatestRow;
    expect(withholdLatest(latest)).toBe(latest);
  });

  it("finds a window that touches withheld returns", () => {
    expect(isAnyReturnHeld(ID, "2010-08-31", "2012-01-31")).toBe(true);
    expect(isAnyReturnHeld(ID, "2010-09-01", "2012-01-31")).toBe(false);
    expect(isAnyReturnHeld(ID, "2009-01-31", "2010-05-31")).toBe(false);
    expect(monthsBefore("2015-03-31", 61)).toBe("2010-02-01");
    expect(monthsBefore("2015-12-31", 12)).toBe("2014-12-01");
  });

  it("touches no other fund", () => {
    expect(hasHeldHistory("BW-FUND-OTHER")).toBe(false);
    expect(isBookHeld("BW-FUND-OTHER", "2010-06-30")).toBe(false);
  });
});

describe("rows", () => {
  const row = (teo: string, r: number | null) => ({ teo, portfolio_gross_return: r, portfolio_market_return: r, weight_sum: 1 });

  it("nulls and marks only the withheld months", () => {
    const out = withholdFundRows(ID, [row("2010-05-31", 0.01), row("2010-06-30", 0.02), row("2010-07-31", null), row("2010-09-30", 0.03)]);
    expect(out[0]).toEqual(row("2010-05-31", 0.01));
    expect(out[1]).toEqual({ teo: "2010-06-30", portfolio_gross_return: null, portfolio_market_return: null, weight_sum: null, withheld: true });
    expect(out[2]).toEqual({ ...out[1], teo: "2010-07-31" }); // no return, but it had holdings statistics
    expect(out[3]).toEqual(row("2010-09-30", 0.03));
  });

  it("knows when nothing is left to serve", () => {
    const empty = { teo: "2010-07-31", portfolio_gross_return: null };
    const held = withholdFundRows(ID, [row("2010-06-30", 0.02), empty]);
    expect(held[1]).toEqual(empty);
    expect(isAllWithheld(held)).toBe(true);
    expect(isAllWithheld([...held, row("2010-09-30", 0.03)])).toBe(false);
    expect(isAllWithheld([empty])).toBe(false); // nothing was withheld
    // Months before the first book carry zero statistics and no return.
    expect(isAllWithheld([{ ...row("2009-12-31", null), weight_sum: 0 }, ...held])).toBe(true);
  });

  it("nulls only the value-weighted block of a style box, in its years", () => {
    const r = (teo: string) => ({ teo, ew: { portfolio_gross_return: 0.01 }, mv: { portfolio_gross_return: 0.02 } });
    const [held, kept] = withholdStyleRows("Large-Growth", [r("2009-06-30"), r("2010-06-30")]);
    expect(held).toEqual({ teo: "2009-06-30", ew: { portfolio_gross_return: 0.01 }, mv: { portfolio_gross_return: null }, mv_withheld: true });
    expect(kept).toEqual(r("2010-06-30"));
    expect(isStyleYearHeld("small-growth", "2009-06-30")).toBe(false);
  });
});

describe("latest rows", () => {
  const base = { ...(latestRow as unknown as FundLatestRow), bw_fund_id: ID, variance_shares_full: { market: 0.8 }, fit_nav_correlation: 0.99, fit_erm3_multifactor_r2: 0.9 } as FundLatestRow;
  const recent = { market: 0.7, window_start: "2025-04-30", window_end: "2026-04-30" } as FundLatestRow["variance_shares_recent"];

  it("nulls only the full-history figures of a fund that still reports", () => {
    const row = { ...base, report_date: "2026-04-30", variance_shares_recent: recent } as FundLatestRow;
    expect(withholdLatest(row)).toEqual({ ...row, variance_shares_full: null, fit_nav_correlation: null });
  });

  it("nulls the figures at the report date when a closed fund's last book is withheld", () => {
    const row = { ...base, report_date: "2010-06-30", variance_shares_recent: { ...recent!, window_start: "2009-07-31", window_end: "2010-06-30" } } as FundLatestRow;
    const out = withholdLatest(row);
    expect([out.portfolio_gross_return, out.total_adj_mv, out.effective_n, out.variance_shares_recent, out.fit_erm3_multifactor_r2]).toEqual([
      null, null, null, null, null,
    ]);
    const fund = { ...(fundRow as unknown as FundRow), bw_fund_id: ID, latest_report_date: "2010-06-30", latest_n_holdings: 40 } as FundRow;
    expect(withholdRegistry(fund).latest_n_holdings).toBeNull();
    expect(withholdRegistry({ ...fund, latest_report_date: "2026-04-30" }).latest_n_holdings).toBe(40);
  });

  it("keeps the return that ended on the withheld book's own date", () => {
    const out = withholdLatest({ ...base, report_date: "2010-05-31", portfolio_gross_return: -0.07 } as FundLatestRow);
    expect([out.portfolio_gross_return, out.effective_n, out.total_adj_mv]).toEqual([-0.07, null, null]);
  });

  it("returns an unaffected fund's row unchanged", () => {
    const row = { ...base, bw_fund_id: "BW-FUND-OTHER" };
    expect(withholdLatest(row)).toBe(row);
  });
});

describe("charts", () => {
  it("withholds a chart by the dates it covers", async () => {
    expect(await isFundRenderHeld("cumulative_return_strip", ID, "2015-07-31")).toBe(true);
    expect(await isFundRenderHeld("cumulative_return_strip", ID, "2015-09-30")).toBe(false); // its 60 months start after the hold
    expect(await isFundRenderHeld("cumulative_return_strip", ID, "2015-10-31")).toBe(false);
    expect(await isFundRenderHeld("top_holdings", ID, "2015-07-31")).toBe(false);
    expect(await isFundRenderHeld("top_holdings", ID, "2010-06-30")).toBe(true);
    expect(await isFundRenderHeld("top_holdings", ID, "latest")).toBe(true); // no date to judge by
    expect(await isFundRenderHeld("top_holdings", "BW-FUND-OTHER", "latest")).toBe(false);
    // quarterly months only: the last 60 reach back 15 years
    chartMonths.rows = Array.from({ length: 80 }, (_, i) => ({ teo: `${2000 + Math.floor(i / 4)}-${["03", "06", "09", "12"][i % 4]}-30`, weight_sum: 1 }));
    expect(await isFundRenderHeld("cumulative_return_strip", ID, "2019-12-31")).toBe(true);
    chartMonths.rows = [];
  });

  it("answers 404 in place of the chart", async () => {
    vi.stubEnv("RENDER_SVC_URL", "https://render.test");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "x-artifact-resolved-as-of": "2010-06-30" } })));
    const res = await renderArtifact({ slug: "cumulative_return_strip", subject_id: ID, as_of: "2010-06-30" });
    expect(res).toMatchObject({ ok: false, status: 404, detail: { code: "data_withheld" } });
    expect((await renderArtifact({ slug: "cumulative_return_strip", subject_id: "BW-FUND-OTHER", as_of: "2010-06-30" })).ok).toBe(true);
  });
});

describe("long-short funds", () => {
  const LS = "BW-FUND-LS";
  beforeEach(() =>
    setFundHistoryHoldsForTest({
      ...HOLDS,
      longShort: {
        [LS]: { b: [["2020-03-31", "2020-08-14"], ["2026-03-31", "9999-12-31"]], a: [["2020-05-29", "2020-10-15"]], books: ["2019-12-31"] },
        "BW-FUND-A-ONLY": { b: [], a: [["2020-05-29", "2020-10-15"]] },
      },
      hedge: ["BW-FUND-HEDGE"],
    }),
  );
  const row = (teo: string): { teo: string; portfolio_gross_return: number | null; weight_sum: number; withheld?: true } => ({ teo, portfolio_gross_return: 0.01, weight_sum: 0.5 });
  const latest = (o: object) => ({ ...latestRow, bw_fund_id: LS, variance_shares_full: { market: 1 }, fit_nav_correlation: 0.5, total_adj_mv: 5, effective_n: 7, n_holdings_active: 40, ...o }) as unknown as FundLatestRow;

  it("withholds returns per clock and never the holdings", () => {
    expect(["2020-03-31", "2020-04-01", "2020-08-14", "2020-08-17"].map((d) => isReturnHeld(LS, d))).toEqual([false, true, true, false]);
    expect([isReturnHeld(LS, "2020-04-01", "available_at"), isReturnHeld(LS, "2020-10-15", "available_at")]).toEqual([false, true]);
    expect(isReturnHeld(LS, "2031-01-02")).toBe(true); // open-ended
    expect(isBookHeld(LS, "2020-06-30")).toBe(false);
  });

  it("withholds net-value figures for the books behind those returns", () => {
    expect(["2019-12-31", "2020-02-29", "2020-03-31", "2020-08-14", "2027-01-31"].map((d) => isNetWeightHeld(LS, d))).toEqual([true, false, true, false, true]);
    expect(isNetWeightHeld("BW-FUND-OTHER", "2020-03-31")).toBe(false);
  });

  it("withholds a whole month when some of its days are, and single days in a daily series", () => {
    const months = ["2020-03-31", "2020-04-30", "2020-08-31", "2020-09-30"].map(row);
    expect(withholdFundRows(LS, months).map((r) => r.withheld ?? false)).toEqual([false, true, true, false]);
    const [held] = withholdFundRows(LS, [{ ...row("2020-04-30"), n_holdings_active: 40 }]);
    expect(held).toMatchObject({ portfolio_gross_return: null, weight_sum: null, n_holdings_active: 40 });
    expect(isAllWithheld([held!])).toBe(true);
    expect(isAnyReturnHeld(LS, "2020-08-31", "2021-07-31")).toBe(true); // that month's return is withheld
    expect(withholdFundRows(LS, ["2020-08-14", "2020-08-17"].map(row), false).map((r) => r.withheld ?? false)).toEqual([true, false]);
  });

  it("nulls full-history figures always, and those at the report date only when its month is withheld", () => {
    expect(withholdLatest(latest({ report_date: "2025-12-31" }))).toMatchObject({ variance_shares_full: null, fit_nav_correlation: null, effective_n: 7, total_adj_mv: 5 });
    expect(withholdLatest(latest({ report_date: "2026-06-30" }))).toMatchObject({ portfolio_gross_return: null, weight_sum: null, effective_n: null, total_adj_mv: 5, n_holdings_active: 40 });
    const fund = { ...(fundRow as unknown as FundRow), bw_fund_id: LS, latest_report_date: "2026-06-30", latest_n_holdings: 40, latest_effective_n: 9 } as FundRow;
    expect(withholdRegistry(fund)).toMatchObject({ latest_n_holdings: 40, latest_effective_n: null });
  });

  it("leaves the default clock alone for a fund listed on the filing clock only", () => {
    expect(hasHeldHistory("BW-FUND-A-ONLY")).toBe(false);
    expect(isReturnHeld("BW-FUND-A-ONLY", "2020-07-01", "available_at")).toBe(true);
  });

  it("drops only ranks whose window holds withheld returns", () => {
    const rank = (metric: string, period_window: string, report_date: string, entity_id = LS) => ({ entity_id, metric, period_window, report_date });
    const kept = [
      rank("portfolio_gross_return", "3m", "2020-12-31"),
      rank("total_adj_mv", "1m", "2026-06-30"),
      rank("portfolio_gross_return", "12m", "2026-06-30", "BW-FUND-OTHER"),
    ];
    const dropped = [rank("portfolio_gross_return", "12m", "2020-12-31"), rank("portfolio_gross_return", "1m", "2026-06-30"), rank("weight_sum", "1m", "2026-06-30")];
    expect(withholdRanks([...kept, ...dropped])).toEqual(kept);
  });

  it("has its own message and code, and is not billed", async () => {
    expect([LS, "BW-FUND-HEDGE", ID].map((id) => fundWithheldError(id).code)).toEqual(["long_short_unavailable", "long_short_unavailable", "data_withheld"]);
    expect([LS, "BW-FUND-HEDGE"].map(isHedgeHeld)).toEqual([false, true]);
    expect(isDataWithheld({ code: "long_short_unavailable" })).toBe(true);
    expect(await isFundRenderHeld("top_holdings", LS, "2026-06-30")).toBe(true);
    expect(await isFundRenderHeld("top_holdings", LS, "2025-12-31")).toBe(false);
  });
});

describe("chat billing", () => {
  it("recognises a withheld result from either tool", () => {
    expect(isDataWithheld({ error: "x", code: "data_withheld" })).toBe(true);
    expect(isDataWithheld({ error: "artifact_render_failed", detail: { code: "data_withheld" } })).toBe(true);
    expect([isDataWithheld({ holdings: [] }), isDataWithheld(null), isDataWithheld({ detail: "text" })]).toEqual([false, false, false]);
  });
});

describe("the sealed list", () => {
  it("opens with its key and with no other", () => {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([c.update(gzipSync(JSON.stringify(HOLDS))), c.final()]);
    const sealed = Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
    expect(openHolds(sealed, key.toString("base64"))).toEqual(HOLDS);
    expect(() => openHolds(sealed, randomBytes(32).toString("base64"))).toThrow();
  });

  it("is an error in production without the key, and nothing is withheld elsewhere", async () => {
    vi.doMock("@/lib/funds/history-holds.sealed", () => ({ SEALED_FUND_HISTORY_HOLDS: "c2VhbGVk" }));
    vi.resetModules();
    const { hasHeldHistory: read } = await import("@/lib/funds/history-holds");
    vi.stubEnv("FUND_HISTORY_HOLDS_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");
    expect(() => read(ID)).toThrow("FUND_HISTORY_HOLDS_KEY");
    vi.stubEnv("VERCEL_ENV", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(read(ID)).toBe(false);
    vi.doUnmock("@/lib/funds/history-holds.sealed");
  });
});
