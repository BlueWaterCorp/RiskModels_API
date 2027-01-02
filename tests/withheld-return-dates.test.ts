import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/dal/funds-zarr-reader", () => ({ readFundPortfolioSeries: vi.fn(async () => []) }));

import { isFundRenderHeld } from "@/lib/artifacts/render-client";
import type { FundLatestRow } from "@/lib/dal/funds-engine";
import {
  isAnyReturnHeld,
  isBookHeld,
  isFilerRenderHeld,
  isHedgeHeld,
  isNetWeightHeld,
  isReturnHeld,
  setFundHistoryHoldsForTest,
  withholdFilerLatest,
  withholdFilerMonths,
  withholdFilerRows,
  withholdFundRows,
  withholdLatest,
  withholdRanks,
} from "@/lib/funds/history-holds";
import { buildActualHistory } from "@/lib/portfolio/actual-history";
import latestRow from "./fixtures/funds/funds_latest.json";

const FUND = "BW-FUND-TEST";
const FILER = "BW-FILER-CIK0000000001";
// One date each: the first day of a month for the fund, mid-quarter for the filer.
beforeEach(() =>
  setFundHistoryHoldsForTest({ funds: {}, styles: {}, returns: { [FUND]: [["2026-05-31", "2026-06-01"]], [FILER]: [["2026-02-10", "2026-02-11"]] } }),
);
afterEach(() => setFundHistoryHoldsForTest(null));

const month = (teo: string) => ({ teo, portfolio_gross_return: 0.01, portfolio_market_return: 0.02, effective_n: 40, weight_sum: 1, n_holdings_active: 60 });

describe("single withheld dates of a fund", () => {
  it("holds that date only, on both clocks", () => {
    for (const clock of ["report_date", "available_at"] as const) {
      expect(["2026-05-29", "2026-06-01", "2026-06-02"].map((d) => isReturnHeld(FUND, d, clock))).toEqual([false, true, false]);
    }
  });

  it("nulls the returns of the month and keeps its holdings figures", () => {
    const out = withholdFundRows(FUND, ["2026-05-31", "2026-06-30", "2026-07-31"].map(month));
    expect(out.map((r) => [r.portfolio_gross_return, r.portfolio_market_return, r.effective_n, r.weight_sum])).toEqual([
      [0.01, 0.02, 40, 1], [null, null, 40, 1], [0.01, 0.02, 40, 1],
    ]);
    expect(out.map((r) => (r as { withheld?: true }).withheld)).toEqual([undefined, true, undefined]);
    const noReturn = { ...month("2026-06-30"), portfolio_gross_return: null, portfolio_market_return: null };
    expect(withholdFundRows(FUND, [noReturn])[0]).toBe(noReturn);
  });

  it("leaves holdings, net weights and hedge ratios alone", () => {
    expect([isBookHeld(FUND, "2026-06-01"), isNetWeightHeld(FUND, "2026-06-01"), isHedgeHeld(FUND)]).toEqual([false, false, false]);
  });

  it("finds windows that hold the date", () => {
    expect(isAnyReturnHeld(FUND, "2025-07-01", "2026-06-30")).toBe(true);
    expect(isAnyReturnHeld(FUND, "2025-07-01", "2026-05-31")).toBe(false);
    expect(isAnyReturnHeld(FUND, "2026-07-01", "2026-12-31")).toBe(false);
  });

  it("nulls the latest row's returns and window figures, not its holdings figures", () => {
    const row = { ...latestRow, bw_fund_id: FUND, report_date: "2026-06-30" } as unknown as FundLatestRow;
    const out = withholdLatest(row);
    expect([out.portfolio_gross_return, out.variance_shares_full, out.fit_nav_correlation, out.fit_erm3_multifactor_r2]).toEqual([null, null, null, null]);
    expect([out.effective_n, out.weight_sum, out.total_adj_mv]).toEqual([row.effective_n, row.weight_sum, row.total_adj_mv]);
  });

  it("drops ranks on returns whose window holds the date, and no others", () => {
    const rank = (metric: string, period_window: string) => ({ entity_id: FUND, metric, period_window, report_date: "2026-08-31" });
    const rows = [rank("portfolio_gross_return", "1m"), rank("portfolio_gross_return", "3m"), rank("effective_n", "3m")];
    expect(withholdRanks(rows)).toEqual([rows[0], rows[2]]);
  });

  it("holds the return chart and no holdings chart", async () => {
    expect(await isFundRenderHeld("cumulative_return_strip", FUND, "2026-06-30")).toBe(true);
    expect(await isFundRenderHeld("top_holdings_erm_stacked", FUND, "2026-06-30")).toBe(false);
  });
});

describe("single withheld dates of a filer", () => {
  it("nulls the quarter row whose following quarter holds the date", () => {
    const out = withholdFilerRows(FILER, ["2025-09-30", "2025-12-31", "2026-03-31"].map(month));
    expect(out.map((r) => r.portfolio_gross_return)).toEqual([0.01, null, 0.01]);
    expect(out[1]).toMatchObject({ withheld: true, effective_n: 40 });
    expect(withholdFilerLatest({ bw_filer_id: FILER, ...month(""), report_date: "2025-12-31" }).portfolio_gross_return).toBeNull();
    expect(withholdFilerLatest({ bw_filer_id: FILER, ...month(""), report_date: "2026-03-31" }).portfolio_gross_return).toBe(0.01);
  });

  it("nulls the month and the shares that rest on it", () => {
    const dec = (rows: string[], recent_window: [string, string]) =>
      withholdFilerMonths(FILER, { rows: rows.map(month), recent_window, variance_shares_full: {}, variance_shares_recent: {}, waterfall_latest_month: {} });
    const near = dec(["2026-01-31", "2026-02-28"], ["2025-12-31", "2026-11-30"]);
    expect(near.rows.map((r) => r.portfolio_gross_return)).toEqual([0.01, null]);
    expect([near.variance_shares_full, near.variance_shares_recent, near.waterfall_latest_month]).toEqual([null, null, null]);
    const later = dec(["2026-02-28", "2026-03-31"], ["2026-03-31", "2027-02-28"]);
    expect([later.variance_shares_full, later.variance_shares_recent, later.waterfall_latest_month]).toEqual([null, {}, {}]);
  });

  it("holds charts built on returns under both id spellings", () => {
    for (const id of [FILER, "BW-FILER-1"]) {
      expect(isFilerRenderHeld("return_composition_bars", id, "2025-12-31")).toBe(true);
      expect(isFilerRenderHeld("return_composition_bars", id, "2025-09-30")).toBe(false);
      expect(isFilerRenderHeld("return_composition_bars", id, "latest")).toBe(true);
      expect(isFilerRenderHeld("top_holdings_erm_stacked", id, "2025-12-31")).toBe(false);
    }
  });

  it("counts the withheld session and keeps the sessions after it", () => {
    const v = [0.01, null, 0.01];
    // Coverage between the two thresholds stays in only while no session before it dropped out.
    const h = buildActualHistory("filer", {
      teo: ["2026-02-10", "2026-02-11", "2026-02-12"], gross_return: v, l1_market: v, l2_sector: v, l3_subsector: v, l3_residual: v,
      style_return: null, weight_coverage: [0.6, 0.6, 0.3], mapping_coverage: [1, 1, 1], holding_report_date: null, withheld: [false, true, false],
    })!;
    expect(h.series.gross).toEqual([0.01, null, 0.01]);
    expect([h.n_gap_periods, h.n_withheld_periods]).toEqual([1, 1]);
  });

  it("does not extend the series to a withheld session outside the coverage rule", () => {
    const v = [0.01, null];
    const h = buildActualHistory("filer", {
      teo: ["2026-02-10", "2026-02-11"], gross_return: v, l1_market: v, l2_sector: v, l3_subsector: v, l3_residual: v,
      style_return: null, weight_coverage: [0.6, 0.05], mapping_coverage: [1, 1], holding_report_date: null, withheld: [false, true],
    })!;
    expect([h.end_date, h.n_withheld_periods]).toEqual(["2026-02-10", 0]);
  });
});
