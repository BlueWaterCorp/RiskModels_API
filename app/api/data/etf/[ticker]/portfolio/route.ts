import { NextResponse, type NextRequest } from "next/server";
import { readSurfacePortfolioSeries, tickerToBwEtfId } from "@/lib/dal/funds-zarr-reader";
import { etfCurrentHoldings, noCurrentHoldingsBody } from "@/lib/dal/etf-universe";
import { inDateRange, lastReturnDate, withholdThinMonths } from "@/lib/portfolio/etf-thin-months";

export const dynamic = "force-dynamic";

/**
 * GET /api/data/etf/:ticker/portfolio?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
 *
 * An ETF's L1/L2/L3 return-decomposition time series (Funds_DAG
 * `surface_portfolios_zarr` — same schema as `/api/funds/{bw_fund_id}/portfolio`:
 * `portfolio_{gross,market,sector,subsector,idiosyncratic}_return`,
 * `identity_residual`, `weight_sum`, `n_holdings_active`, `effective_n`,
 * `top10_weight_sum`). `weight_basis` is reported in the
 * response (`time_varying`: each month uses the holdings of the month before).
 * `variance_shares` carries the
 * diversification-credited full-window market/sector/subsector/residual shares.
 * Months with `n_holdings_active` of 3 or fewer have null returns
 * (`n_months_withheld` counts the returns withheld in the response, not months
 * that had none). `variance_shares` is null when any return in the full history
 * is withheld, whatever dates are asked.
 * `X-Data-As-Of` is the last month with a return.
 * Soft gateway auth (public read). 404 when the ETF has no `ds_portfolio.zarr`, and
 * (`code: etf_no_current_holdings`) when its latest book has no holding we cover:
 * the series would end years ago, from books we no longer stand behind. 503 when a
 * series exists but its latest book cannot be read, so an old one never slips out.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ ticker: string }> },
) {
  const { ticker } = await params;
  if (!ticker) return NextResponse.json({ error: "ticker is required" }, { status: 400 });

  const url = new URL(request.url);
  const startDate = url.searchParams.get("start_date")?.trim() || undefined;
  const endDate = url.searchParams.get("end_date")?.trim() || undefined;
  for (const d of [startDate, endDate]) {
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      return NextResponse.json({ error: "start_date / end_date must be YYYY-MM-DD" }, { status: 400 });
    }
  }

  const held = await etfCurrentHoldings(ticker);
  if (held === "none") return NextResponse.json(noCurrentHoldingsBody(ticker), { status: 404 });

  // The whole history, whatever dates are asked: variance_shares is measured over all of it.
  const series = await readSurfacePortfolioSeries(tickerToBwEtfId(ticker));
  const served = series && inDateRange(withholdThinMonths(series), series, startDate, endDate);
  if (!served) return NextResponse.json({ error: "ETF not found or no portfolio decomposition available" }, { status: 404 });

  if (held === "unknown") {
    return NextResponse.json(
      { error: "Temporarily unavailable", message: "The ETF's latest holdings could not be checked. Try again in a minute." },
      { status: 503, headers: { "Retry-After": "60" } },
    );
  }

  const headers = new Headers();
  const asOf = lastReturnDate(served);
  if (asOf) headers.set("X-Data-As-Of", asOf);
  return NextResponse.json({ ticker: ticker.trim().toUpperCase(), ...served }, { headers });
}
