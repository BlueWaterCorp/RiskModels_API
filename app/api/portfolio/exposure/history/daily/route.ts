/**
 * POST /api/portfolio/exposure/history/daily — daily model history feed.
 *
 * Same contract as /portfolio/exposure/history (tickers only, signed Parquet
 * URLs, SDK joins locally), but every trading day instead of month-ends. Read
 * straight from the ERM3 hedge-weights and returns stores (no extra stored
 * data); names delivered as one Parquet file per calendar year. The ETF
 * covariance stays month-end (from the month-end panel): a 252-day covariance
 * barely moves day to day, and the SDK uses the latest month-end on or before
 * each day.
 *
 * History follows the served-history policy (lib/dal/served-history.ts), as on
 * the month-end feed: rows start 2010-12-08 (hedge ratios); explained-risk
 * shares and stock_var are null before 2011-12-07, lstar_level before
 * 2013-01-01 (`history_available_from`, `warnings`).
 *
 * Tickers resolve point in time through `ticker_windows`, as on the month-end
 * feed (ERM3-73).
 *
 * Measured 2026-10-08: reading full daily history (2006 → today, before the
 * served-history floor) took ~7 s for 25 names and ~19 s for 1000; writing
 * Parquet dominates for large books.
 */

import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { withBilling, BillingContext } from "@/lib/agent/billing-middleware";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import { addMetadataHeaders, buildMetadataBody } from "@/lib/dal/response-headers";
import { readDailyExposureHistory, readExposureMonthEndPanel } from "@/lib/dal/zarr-reader";
import { ExposureHistoryRequestSchema } from "@/lib/api/schemas";
import {
  COV_COLUMNS,
  EXPOSURE_FIELD_START,
  EXPOSURE_HISTORY_START,
  NAME_COLUMNS,
  buildDailyNameRows,
  buildHistoryTables,
  dailyCoverage,
  dailyYears,
  maskBeforeServedStart,
  historyTickerWindows,
  resolveHistoryNames,
  TICKER_RESOLUTION_NOTE,
  TICKER_WINDOWS_UNAVAILABLE_NOTE,
  servedStartWarnings,
  toParquet,
} from "@/lib/portfolio/exposure-history";
import { clampStart } from "@/lib/dal/served-history";
import { resolveAll } from "@/lib/portfolio/signed-exposure-data";
import {
  EXPOSURE_HISTORY_URL_TTL_SECONDS,
  serveExposureHistorySet,
  writeExposureHistorySet,
} from "@/lib/supabase/storage";
import { getCorsHeaders } from "@/lib/cors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const URL_TTL_SECONDS = EXPOSURE_HISTORY_URL_TTL_SECONDS;

async function getItemCount(req: NextRequest): Promise<number | undefined> {
  try {
    const body = await req.clone().json();
    if (!Array.isArray(body?.tickers)) return undefined;
    return new Set(body.tickers.map((t: unknown) => String(t ?? "").toUpperCase())).size;
  } catch {
    return undefined;
  }
}

/** First day of the month before `date`: the covariance needs the month-end preceding the first day. */
function monthBefore(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1, 1);
  return d.toISOString().slice(0, 10);
}

export const POST = withBilling(
  async (request: NextRequest, context: BillingContext) => {
    const origin = request.headers.get("origin");
    const headers = getCorsHeaders(origin);

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid request", message: "Body must be valid JSON" },
        { status: 400, headers },
      );
    }
    const validation = ExposureHistoryRequestSchema.safeParse(payload);
    if (!validation.success) {
      return NextResponse.json(
        { error: "Invalid request", message: validation.error.issues[0].message },
        { status: 400, headers },
      );
    }
    const { tickers, end } = validation.data;
    // Default and earliest start: the served-history start (per-column floors applied below).
    const start = clampStart(validation.data.start, EXPOSURE_HISTORY_START)!;
    const warnings = servedStartWarnings(validation.data.start);

    try {
      const fetchStart = performance.now();
      // Point in time (ERM3-73): see the month-end route.
      const { windows: tickerWindows, targets: windowTargets, unavailable: windowsUnavailable } = await historyTickerWindows(tickers);
      const { names, directEtfs, dropped, targets } = await resolveHistoryNames(tickers, (ts, refusals) => resolveAll(ts, undefined, refusals), windowTargets);
      if (!names.length && !directEtfs.length) {
        return NextResponse.json(
          {
            error: "No data",
            message: "None of the requested tickers has model history in range.",
            dropped,
            history_available_from: EXPOSURE_FIELD_START,
          },
          { status: 422, headers },
        );
      }

      const [daily, panel] = await Promise.all([
        readDailyExposureHistory({ symbols: names.map((n) => n.symbol), start, end }),
        readExposureMonthEndPanel({ symbols: [], start: monthBefore(start), end }),
      ]);
      if (!daily || !panel) {
        return NextResponse.json(
          { error: "Unavailable", message: "Daily history or the month-end covariance panel is not available." },
          { status: 503, headers },
        );
      }
      maskBeforeServedStart(daily.teos, daily.bySymbol);

      const { delivered, noData } = dailyCoverage(daily, names);
      const bySymbol = new Map(names.map((n) => [n.symbol, n]));
      for (const sym of noData) {
        for (const t of bySymbol.get(sym)!.tickers) dropped.push({ ticker: t, reason: "no_data_in_range" });
      }
      const deliveredNames = delivered.map((s) => bySymbol.get(s)!);
      const cov = buildHistoryTables(panel, deliveredNames, directEtfs);
      const etfsDelivered = directEtfs.filter((e) => cov.covEtfs.includes(e));
      for (const e of directEtfs) {
        if (!etfsDelivered.includes(e)) dropped.push({ ticker: e, reason: "etf_without_covariance" });
      }
      const billable = delivered.length + etfsDelivered.length;
      if (billable === 0) {
        return NextResponse.json(
          {
            error: "No data",
            message: "None of the requested tickers has model history in range.",
            dropped,
            history_available_from: EXPOSURE_FIELD_START,
          },
          { status: 422, headers },
        );
      }
      context.setBillableItemCount?.(Math.min(billable, new Set(tickers.map((t) => t.toUpperCase())).size));

      const cacheKey = createHash("sha256")
        .update(
          JSON.stringify({
            f: "daily",
            s: deliveredNames.map((n) => `${n.symbol}:${n.tickers[0]}`).sort(),
            e: [...directEtfs].sort(),
            start,
            end: end ?? null,
            // A set built without the reviewed events is never served to a call that has them.
            ...(windowsUnavailable ? { pit: "unavailable" } : {}),
            last: daily.teos[daily.teos.length - 1] ?? null,
            built: panel.attrs.built_utc ?? null,
            // Sets written before the served-history floors applied hold pre-floor rows.
            served: EXPOSURE_FIELD_START,
          }),
        )
        .digest("hex")
        .slice(0, 32);

      // Cache rules shared with the month-end route and the cleanup cron:
      // lib/supabase/storage.ts, docs/EXPOSURE_HISTORY_FEED.md "Storage and cleanup".
      const built = panel.attrs.built_utc;
      const parts: Array<{ year: string; url: string; rows: number }> = [];
      let covUrl: string;
      // Every non-empty year must be in a served set (a set from before a new
      // year had rows is not reused).
      const yearRows = new Map<string, ReturnType<typeof buildDailyNameRows>>();
      for (const year of dailyYears(daily)) {
        const rows = buildDailyNameRows(daily, deliveredNames, year);
        if (rows.length > 0) yearRows.set(year, rows);
      }
      const required = [...[...yearRows.keys()].map((y) => `names_${y}`), "cov"];
      const hit = await serveExposureHistorySet(cacheKey, built, required, URL_TTL_SECONDS);
      const cached = Boolean(hit);
      if (hit) {
        for (const [year, rows] of yearRows) parts.push({ year, url: hit[`names_${year}`], rows: rows.length });
        covUrl = hit.cov;
      } else {
        const files: Array<{ name: string; bytes: Buffer }> = [];
        for (const [year, rows] of yearRows) files.push({ name: `names_${year}`, bytes: await toParquet(rows, NAME_COLUMNS) });
        files.push({ name: "cov", bytes: await toParquet(cov.cov, COV_COLUMNS) });
        const urls = await writeExposureHistorySet(cacheKey, built, files, URL_TTL_SECONDS);
        for (const [year, rows] of yearRows) parts.push({ year, url: urls[`names_${year}`], rows: rows.length });
        covUrl = urls.cov;
      }

      const metadata = await getRiskMetadata();
      const latency = Math.round(performance.now() - fetchStart);
      const response = NextResponse.json(
        {
          as_of: {
            first_teo: daily.teos[0] ?? null,
            last_teo: daily.teos[daily.teos.length - 1] ?? null,
            days: daily.teos.length,
            frequency: "daily",
            covariance_frequency: "month_end",
            note: "Use the latest covariance month-end on or before each day (the SDK does this).",
            etf_mapping: "current symbol registry (not point-in-time)",
            ticker_resolution: TICKER_RESOLUTION_NOTE,
          },
          files: {
            names: { format: "parquet", columns: NAME_COLUMNS, parts },
            cov: {
              url: covUrl,
              format: "parquet",
              rows: cov.cov.length,
              columns: COV_COLUMNS,
              description: "Daily ETF return covariance over the 252 trading days ending each month-end; upper triangle.",
            },
            expires_in_seconds: URL_TTL_SECONDS,
            cached,
          },
          names_delivered: delivered.length,
          etfs_in_covariance: cov.covEtfs,
          ticker_windows: tickerWindows,
          window_targets: targets,
          dropped,
          ...(dropped.length ? { partial: true } : {}),
          history_available_from: EXPOSURE_FIELD_START,
          warnings,
          notes: [
            ...(windowsUnavailable ? [TICKER_WINDOWS_UNAVAILABLE_NOTE] : []),
            "Derived data only: no prices, market caps or return series.",
            "l1_mkt_beta equals -l1_mkt_hr exactly (L1 has one factor, SPY).",
            "Join locally with dated holdings via the SDK (client.exposure_history(..., frequency='daily')).",
          ],
          _metadata: buildMetadataBody(metadata, { data_source: "zarr" }),
          _agent: { cost_usd: context.costUsd, request_id: context.requestId, latency_ms: latency },
        },
        { headers: { ...headers, "X-Data-Fetch-Latency-Ms": String(latency) } },
      );
      addMetadataHeaders(response, metadata);
      return response;
    } catch (err) {
      console.error("[portfolio/exposure/history/daily] failed:", err);
      return NextResponse.json(
        { error: "Internal error", message: "Daily exposure history failed" },
        { status: 500, headers },
      );
    }
  },
  { capabilityId: "portfolio-exposure-history-daily", getItemCount },
);

export async function OPTIONS(request: NextRequest) {
  const origin = request.headers.get("origin");
  return new NextResponse(null, { status: 204, headers: getCorsHeaders(origin) });
}
