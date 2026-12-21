/**
 * GET /fundamentals/{ticker}
 *
 * raw-field-ok-file: market_cap is served under Exhibit B(e) — withBilling
 * makes this an authenticated environment, the route is per-symbol/per-request,
 * and the value is ancillary to the derived capital-cost outputs. Raw vendor
 * line items are withheld by lib/api/fundamentals-contract (allowlist + per-cell
 * SEC-provenance gate); only SEC-basis facts ship.
 */
import { refusalFields, type TickerRefusal } from "@/lib/identity/ticker-policy";
import { NextRequest, NextResponse } from "next/server";
import { getCorsHeaders } from "@/lib/cors";
import { withBilling, BillingContext } from "@/lib/agent/billing-middleware";
import { dashSpelling, getResolvedFundamentals } from "@/lib/dal/fundamentals-subject";
import {
  resolutionDisclosure,
  resolutionDisclosureHeaders,
  isShareClassSibling,
} from "@/lib/dal/resolution-disclosure";
import {
  getFundamentalsSensitivityGrid,
  DEFAULT_ERP_GRID,
  RF_TENORS,
} from "@/lib/dal/fundamentals-zarr-reader";
import {
  buildFundamentalsDisclosures,
  sanitizeFundamentalsRow,
} from "@/lib/api/fundamentals-contract";
import {
  resolveSymbolByTicker,
  fetchLatestMetricsWithFallback,
} from "@/lib/dal/risk-engine-v3";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import { addMetadataHeaders, buildMetadataBody } from "@/lib/dal/response-headers";
import { FundamentalsRequestSchema } from "@/lib/api/schemas";
import { SERVED_HISTORY_START, historyAvailableFromError } from "@/lib/dal/served-history";

/**
 * GET /api/fundamentals/{ticker} — PIT quarterly fundamentals, DERIVED-ONLY.
 *
 * H.69 remediation posture: authenticated + billed per call (withBilling),
 * strictly per-symbol (no batch variant exists and none may be added), JSON
 * only (no CSV/parquet bulk export), periods hard-capped at 40, and every row
 * passes the fundamentals-contract allowlist before serialization — raw
 * vendor line items never leave the DAL.
 *
 * PIT: rows are visible iff filed_date <= as_of. Never "latest".
 */

/**
 * Current market cap (EODHD Exhibit B(e)) from the existing metrics surface —
 * a CURRENT snapshot, not PIT per quarter (the fundamentals store carries no
 * price plane). Best-effort: null on any failure, never fails the request.
 * Withheld when a sibling share class answers (ERM3-88), as on /metrics, and for
 * a delisted company or a stale row, whose last market cap is not current.
 */
async function fetchCurrentMarketCap(
  ticker: string,
  resolution: Awaited<ReturnType<typeof resolveSymbolByTicker>>,
): Promise<number | null> {
  try {
    const symbolRecord = resolution ?? (await resolveSymbolByTicker(dashSpelling(ticker)));
    if (!symbolRecord || isShareClassSibling(symbolRecord)) return null;
    if (resolution?.delisted) return null;
    const latest = await fetchLatestMetricsWithFallback(
      symbolRecord.symbol,
      ["market_cap"],
      "daily",
    );
    if (resolution) {
      // Answering for another ticker: serve the cap only from the current release's date.
      const { data_as_of } = await getRiskMetadata();
      if (!latest?.teo || !data_as_of || latest.teo < data_as_of) return null;
    }
    const v = latest?.metrics?.market_cap;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch (err) {
    console.warn("[Fundamentals API] market_cap lookup failed", { ticker, err });
    return null;
  }
}

export const GET = withBilling(
  async (request: NextRequest, _context: BillingContext) => {
    const rawTicker = request.nextUrl.pathname.split("/").pop();
    const origin = request.headers.get("origin");
    const sp = request.nextUrl.searchParams;

    const validation = FundamentalsRequestSchema.safeParse({
      ticker: rawTicker,
      as_of: sp.get("as_of") ?? undefined,
      periods: sp.get("periods") ?? undefined,
      erp: sp.get("erp") ?? undefined,
      tax_rate: sp.get("tax_rate") ?? undefined,
      rf_tenor: sp.get("rf_tenor") ?? undefined,
      grid: sp.get("grid") ?? undefined,
      erp_grid: sp.get("erp_grid") ?? undefined,
      rf_tenor_grid: sp.get("rf_tenor_grid") ?? undefined,
    });
    if (!validation.success) {
      return NextResponse.json(
        {
          error: "Malformed request",
          message: validation.error.issues[0].message,
        },
        { status: 400, headers: getCorsHeaders(origin) },
      );
    }

    const { ticker, periods, erp, tax_rate, rf_tenor, grid, erp_grid, rf_tenor_grid } =
      validation.data;
    const asOf = validation.data.as_of ?? new Date().toISOString().slice(0, 10);
    const floorErr = historyAvailableFromError(
      validation.data.as_of,
      SERVED_HISTORY_START.cost_of_capital,
    );
    if (floorErr) {
      return NextResponse.json(floorErr, { status: 404, headers: getCorsHeaders(origin) });
    }

    try {
      const fetchStart = performance.now();
      const readGrid = (key: string) =>
        getFundamentalsSensitivityGrid(key, {
          asOf,
          erpGrid: erp_grid ?? DEFAULT_ERP_GRID,
          rfTenorGrid: rf_tenor_grid ?? RF_TENORS,
          taxRate: tax_rate,
        });
      // Started together, so the rows and the grid read the same opened store.
      const refusals = new Map<string, TickerRefusal>();
      const [result, ownGrid] = await Promise.all([
        getResolvedFundamentals(ticker, {
          asOf,
          periods,
          erp,
          taxRate: tax_rate,
          rfTenor: rf_tenor,
        }, refusals),
        grid ? readGrid(ticker) : Promise.resolve(null),
      ]);

      if (!result) {
        const metadata = await getRiskMetadata();
        const response = NextResponse.json(
          { error: "Symbol not found", ...refusalFields(refusals.get(dashSpelling(ticker))) },
          { status: 404, headers: getCorsHeaders(origin) },
        );
        addMetadataHeaders(response, metadata);
        return response;
      }

      const [metadata, marketCap, sensitivityGrid] = await Promise.all([
        getRiskMetadata(),
        fetchCurrentMarketCap(ticker, result.resolution),
        grid && result.storeKey !== ticker ? readGrid(result.storeKey) : Promise.resolve(ownGrid),
      ]);

      // Licensing gate: every row is reduced to the contract allowlist here.
      const rows = result.rows.map((row) =>
        sanitizeFundamentalsRow(row as unknown as Record<string, unknown>),
      );

      const responseBody = {
        ticker: result.ticker,
        ...resolutionDisclosure(result.resolution),
        ...(result.answered_by ? { answered_by: result.answered_by } : {}),
        as_of: asOf,
        periods_returned: rows.length,
        rows,
        market_cap: {
          value: marketCap,
          basis: "current_snapshot",
          note: "Current market cap, not point-in-time per quarter.",
        },
        ...(grid ? { sensitivity_grid: sensitivityGrid } : {}),
        disclosures: buildFundamentalsDisclosures({ erp, tax_rate, as_of: asOf, rf_tenor }),
        _metadata: buildMetadataBody(metadata),
      };

      const fetchLatency = Math.round(performance.now() - fetchStart);
      // Private: per-call billed surface — never let a shared cache serve
      // unbilled hits. JSON only by design (no bulk/CSV export).
      const response = NextResponse.json(responseBody, {
        headers: {
          ...getCorsHeaders(origin),
          ...resolutionDisclosureHeaders(result.resolution),
          ...(result.answered_by?.ticker
            ? { "X-Ticker-Holder-Ticker": result.answered_by.ticker }
            : {}),
          "Content-Type": "application/json",
          "Cache-Control": "private, max-age=300",
          "X-Data-Fetch-Latency-Ms": String(fetchLatency),
        },
      });
      addMetadataHeaders(response, metadata);
      return response;
    } catch (error) {
      console.error(`[Fundamentals API] Exception fetching ${ticker}:`, error);
      const metadata = await getRiskMetadata();
      const response = NextResponse.json(
        { error: "Internal server error" },
        { status: 500 },
      );
      addMetadataHeaders(response, metadata);
      return response;
    }
  },
  { capabilityId: "fundamentals" },
);
