import { NextResponse, type NextRequest } from "next/server";
import { withBilling, type BillingContext } from "@/lib/agent/billing-middleware";
import { fetchFund, fetchFundLatest } from "@/lib/dal/funds-engine";
import { readDailyReturnsCube } from "@/lib/dal/funds-zarr-reader";
import { dataWithheldBody, FundDataWithheldError } from "@/lib/funds/history-holds";
import { buildActualHistory, parseActualHistoryWindow, parseLagBasis } from "@/lib/portfolio/actual-history";

export const dynamic = "force-dynamic";

/**
 * GET /api/funds/{bw_fund_id}/attribution-history?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&lag_basis=report_date|available_at
 *
 * Daily return attribution of the fund's reported books (market, sector,
 * subsector, residual), weights changing at each book. `history_kind:
 * "actual"`; `lag_basis` picks the clock that places each book: report_date
 * (`time_basis: "period_of_report"`, default) or available_at
 * (`time_basis: "filing_available"`, from the first trading day after filing). The series starts at
 * `first_reliable_date`, set by the coverage rule in `first_reliable_rule`;
 * sessions outside the rule after that date carry null legs. `coverage` is the
 * priced share of the book each session. Sessions being rebuilt are null and
 * counted in `n_withheld_periods`.
 */
export const GET = withBilling(
  async (request: NextRequest, _context: BillingContext) => {
    const segments = request.nextUrl.pathname.split("/");
    const bwFundId = segments[segments.length - 2];
    if (!bwFundId) {
      return NextResponse.json({ error: "bw_fund_id is required" }, { status: 400 });
    }
    const parsed = parseActualHistoryWindow(request.nextUrl.searchParams);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const basis = parseLagBasis(request.nextUrl.searchParams);
    if (!basis.ok) return NextResponse.json({ error: basis.error }, { status: 400 });

    const fund = await fetchFund(bwFundId);
    if (!fund) return NextResponse.json({ error: "Fund not found" }, { status: 404 });

    const [cube, latest] = await Promise.all([
      readDailyReturnsCube("fund", bwFundId, basis.lagBasis),
      fetchFundLatest(bwFundId),
    ]);
    const modelVersion = latest?.model_version ?? null;
    const history = cube ? buildActualHistory("fund", cube, parsed.window, basis.lagBasis) : null;
    const { startDate = "", endDate = "9999-12-31" } = parsed.window;
    const noReturns = !history || history.series.gross.every((x) => x == null);
    if (noReturns && cube?.withheld?.some((w, i) => w && cube.teo[i]! >= startDate && cube.teo[i]! <= endDate)) {
      return NextResponse.json(
        dataWithheldBody(new FundDataWithheldError(), { lag_basis: basis.lagBasis, bw_fund_id: bwFundId }),
        { status: 404 },
      );
    }
    if (!history) {
      return NextResponse.json(
        {
          lag_basis: basis.lagBasis,
          error: cube
            ? "No session of this fund's reported history meets the coverage rule in the requested window"
            : "No attribution history available for this fund",
          bw_fund_id: bwFundId,
        },
        { status: 404 },
      );
    }

    const headers = new Headers({ "X-Data-As-Of": history.end_date });
    if (fund.latest_filing_date) headers.set("X-Data-Filing-Date", fund.latest_filing_date);
    if (modelVersion) headers.set("X-Risk-Model-Version", modelVersion);
    return NextResponse.json(
      {
        bw_fund_id: bwFundId,
        ticker: fund.ticker,
        fund_name: fund.fund_name,
        ...history,
        model: history.model ? { ...history.model, model_version: modelVersion } : null,
      },
      { headers },
    );
  },
  { capabilityId: "fund-attribution-history" },
);
