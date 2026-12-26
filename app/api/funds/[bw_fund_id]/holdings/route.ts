import { NextResponse, type NextRequest } from "next/server";
import { withBilling, type BillingContext } from "@/lib/agent/billing-middleware";
import { isCalendarDate } from "@/lib/api/schemas";
import { fetchFund } from "@/lib/dal/funds-engine";
import {
  readFundHoldingsBook,
  readFundHoldingsTopN,
  type FundHoldingsTimeBasis,
} from "@/lib/dal/funds-zarr-reader";
import { dataWithheldBody, FundDataWithheldError } from "@/lib/funds/history-holds";

export const dynamic = "force-dynamic";

const DEFAULT_TOP_N = 25;
const MAX_TOP_N = 5000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const DATED_RESPONSE_FIELDS = new Set([
  "report_date",
  "time_basis",
  "filing_date_source",
  "has_new_data",
  "book_rows",
  "universe_dropped_mv",
  "ticker_as_of",
]);

function legacySnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => !DATED_RESPONSE_FIELDS.has(key)),
  );
}

/**
 * GET /api/funds/{bw_fund_id}/holdings?limit=25&as_of=YYYY-MM-DD&time_basis=report_date
 *
 * The fund's full book at its latest report date, shorts included (negative
 * `adj_mv`), from the per-fund `ds_ph.zarr` on GCS. Ranked by |adj_mv|; each
 * holding has `bw_sym_id`, `ticker`, `adj_mv` and a signed
 * `weight` against reported net assets (gross value when unavailable). `book`
 * gives long/short/net/gross totals over
 * every position, whatever `limit` is. Default `limit = 25`, max 5000.
 *
 * An undated request falls back to the precomputed top-25 longs
 * (`fund_holdings_top`) when the fund has no ds_ph.zarr; dated requests never
 * fall forward. `source` says which store answered.
 */
export const GET = withBilling(
  async (request: NextRequest, _context: BillingContext) => {
    const segments = request.nextUrl.pathname.split("/");
    const bwFundId = segments[segments.length - 2];
    if (!bwFundId) {
      return NextResponse.json(
        { error: "bw_fund_id is required" },
        { status: 400 },
      );
    }

    const limitParam = request.nextUrl.searchParams.get("limit");
    let limit = DEFAULT_TOP_N;
    if (limitParam !== null) {
      const parsed = Number(limitParam);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return NextResponse.json(
          { error: "limit must be a positive integer" },
          { status: 400 },
        );
      }
      limit = Math.min(Math.floor(parsed), MAX_TOP_N);
    }

    const asOfParam = request.nextUrl.searchParams.get("as_of");
    if (asOfParam !== null && (!ISO_DATE.test(asOfParam) || !isCalendarDate(asOfParam))) {
      return NextResponse.json(
        { error: "as_of must be YYYY-MM-DD" },
        { status: 400 },
      );
    }
    const asOf = asOfParam ?? undefined;

    const timeBasisRaw = request.nextUrl.searchParams.get("time_basis");
    if (!asOf && timeBasisRaw !== null) {
      return NextResponse.json(
        {
          error: "as_of is required when time_basis is set",
          code: "as_of_required",
          detail: "time_basis only selects a dated book; include an as_of cutoff date.",
          example: `?as_of=2020-06-30&time_basis=${timeBasisRaw}`,
        },
        { status: 400 },
      );
    }
    if (asOf && timeBasisRaw === null) {
      // A dated request must say which clock it means. The two answers differ by
      // the filing lag (Contrafund's 2020-06-30 book was filed 2020-08-20), and a
      // silent report_date default would hand a backtest a book nobody had yet.
      return NextResponse.json(
        {
          error: "time_basis is required when as_of is set",
          code: "time_basis_required",
          detail:
            "as_of can mean two different books. report_date returns the book the fund " +
            "reported for the latest period ending on or before as_of, even if it was " +
            "filed later. available_date returns the latest book whose filing date is on " +
            "or before as_of, i.e. what an outsider could have known that day.",
          options: {
            report_date: "Book for the period ending on or before as_of (may be filed after as_of).",
            available_date: "Book filed on or before as_of (no look-ahead).",
          },
          examples: [
            `?as_of=${asOf}&time_basis=report_date`,
            `?as_of=${asOf}&time_basis=available_date`,
          ],
        },
        { status: 400 },
      );
    }
    const timeBasisParam = timeBasisRaw ?? "report_date";
    if (timeBasisParam !== "report_date" && timeBasisParam !== "available_date") {
      return NextResponse.json(
        { error: "time_basis must be report_date or available_date" },
        { status: 400 },
      );
    }
    const timeBasis = timeBasisParam as FundHoldingsTimeBasis;

    const fund = await fetchFund(bwFundId);
    if (!fund) {
      return NextResponse.json({ error: "Fund not found" }, { status: 404 });
    }

    let book: Awaited<ReturnType<typeof readFundHoldingsBook>>;
    let snapshot: typeof book | Awaited<ReturnType<typeof readFundHoldingsTopN>>;
    try {
      book = asOf
        ? await readFundHoldingsBook(bwFundId, limit, asOf, timeBasis)
        : await readFundHoldingsBook(bwFundId, limit);
      // The fallback table is latest-only. It remains part of the undated route,
      // but cannot answer a point-in-time request without risking a fall-forward.
      snapshot = book ?? (asOf ? null : await readFundHoldingsTopN(bwFundId, limit));
    } catch (err) {
      if (!(err instanceof FundDataWithheldError)) throw err;
      return NextResponse.json(dataWithheldBody(err, { bw_fund_id: bwFundId }), { status: 404 });
    }
    if (!snapshot) {
      return NextResponse.json(
        {
          error: asOf
            ? "No holdings exist for this fund at or before the requested date"
            : "No holdings panel available for this fund",
          bw_fund_id: bwFundId,
        },
        { status: 404 },
      );
    }

    const headers = new Headers({ "X-Data-As-Of": snapshot.teo });
    const selectedFilingDate = book?.filing_date ?? null;
    // A dated request echoes the selected book's own filing date, never another
    // book's. Under report_date it may be after as_of: that is the disclosure
    // (the 2020-06-30 book was filed 2020-08-20), not a leak.
    const filingDate = asOf
      ? selectedFilingDate
      : selectedFilingDate ?? fund.latest_filing_date;
    if (filingDate) {
      headers.set("X-Data-Filing-Date", filingDate);
    }

    const responseSnapshot = asOf
      ? {
          ...snapshot,
          report_date: book?.report_date ?? snapshot.teo,
          filing_date: filingDate,
          time_basis: book?.time_basis ?? timeBasis,
          ticker_as_of: "current_registry",
        }
      : legacySnapshot(snapshot as unknown as Record<string, unknown>);

    return NextResponse.json({
      bw_fund_id: bwFundId,
      ticker: fund.ticker,
      fund_name: fund.fund_name,
      equity_style_9box: fund.equity_style_9box,
      source: book ? "full_book" : "top_25_longs",
      ...responseSnapshot,
    }, { headers });
  },
  { capabilityId: "fund-holdings" },
);
