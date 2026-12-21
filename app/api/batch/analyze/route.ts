import { refusalFields, type TickerRefusal } from "@/lib/identity/ticker-policy";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { withBilling, BillingContext } from "@/lib/agent/billing-middleware";
import { hasRiskMetrics } from "@/lib/risk/has-risk-metrics";
import {
  resolveSymbolByTicker,
  fetchHistory,
  pivotHistory,
  fetchLatestMetricsWithFallback,
} from "@/lib/dal/risk-engine-v3";
import { batchReturnsFromPivoted } from "@/lib/api/batch-returns";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import { addMetadataHeaders, buildMetadataBody } from "@/lib/dal/response-headers";
import { formatResponse } from "@/lib/api/format-response";
import { BatchAnalyzeRequestSchema } from "@/lib/api/schemas";
import { dispatchWebhookEvent } from "@/lib/api/webhooks";
import { getCorsHeaders } from "@/lib/cors";
import {
  computeHedgeRecommendationSnapshot,
} from "@/lib/risk/hedge-recommendation-service";
import {
  buildHedgeLevels,
  type HedgeLevelsBlock,
} from "@/lib/risk/hedge-levels";
import { annualizedVolFromDailyVariance } from "@/lib/risk/annualized-vol";
import { DEFAULT_USER_SEGMENT } from "@/lib/dal/hedge-recommendation";
import { resolutionDisclosure, type ResolvedVia } from "@/lib/dal/resolution-disclosure";

function getSupabase() {
  return createAdminClient();
}

// Helper: Map sector codes to representative ETFs
function sectorCodeToETF(sectorCode: string): string {
  const sectorMap: Record<string, string> = {
    "10": "XLK", // Technology
    "15": "XLF", // Financials
    "20": "XLI", // Industrials
    "25": "XLE", // Energy
    "30": "XLU", // Utilities
    "35": "XLP", // Consumer Staples
    "40": "XLY", // Consumer Discretionary
    "45": "XLB", // Materials
    "50": "XLI", // Communication (using Industrials as proxy)
    "55": "XLV", // Health Care
    "60": "XLRE", // Real Estate
  };
  return sectorMap[sectorCode] || "XLK";
}

// Helper: Map industry codes to representative ETFs
function industryCodeToETF(industryCode: string): string {
  // For now, map to sector ETFs - can be expanded for finer granularity
  const industryMap: Record<string, string> = {
    // Technology industries
    "1010": "XLK", // Software
    "1020": "XLK", // Hardware
    "1030": "XLK", // Semiconductors
    // Financial industries
    "1510": "XLF", // Banks
    "1520": "XLF", // Insurance
    // ... add more as needed
  };
  return industryMap[industryCode] || "XLK";
}

interface PositionAnalysis {
  ticker: string;
  status: "success" | "error";
  error?: string;
  /** Machine-readable reason when `status` is `"error"`. */
  error_code?: "symbol_not_found" | "no_risk_metrics" | "internal_error";
  /** Ticker exactly as requested (uppercased). */
  requested_ticker?: string;
  /**
   * False when the numbers belong to a sibling share class (e.g. GOOGL
   * answered with GOOG's modelled series). Projection is disclosed, per the
   * notation-vs-projection split from #294; notation rewrites (BRK.B → BRK-B)
   * are the same security and stay silent (`is_modelled_class: true`).
   */
  is_modelled_class?: boolean;
  /** Registry ticker whose modelled series answered this request. */
  modelled_ticker?: string | null;
  /** Share class of the requested ticker, when projected. */
  share_class?: string | null;
  /** Share class of the modelled ticker, when projected. */
  modelled_share_class?: string | null;
  /**
   * Present only when no live registry row carries the ticker:
   * `most_recent_holder` — answered by the security that holds or most
   * recently held it; `share_class_sibling` — answered by a sibling share
   * class of the same company (GOOGL → GOOG). See GET /ticker-returns
   * `resolved_via`.
   */
  resolved_via?: ResolvedVia;
  /** With `share_class_sibling`: price fields are not served. */
  price_withheld?: boolean;
  /** Closed in security_master or flagged delisted in the registry. */
  delisted?: boolean;
  /** The ticker now belongs to a security the API cannot serve. */
  ticker_reassigned?: boolean;
  reason?: TickerRefusal["code"];
  refusal?: TickerRefusal;
  current_holder?: { symbol: string; name: string | null };
  /** The resolution check could not read its evidence; answer unchecked. */
  resolution_degraded?: boolean;
  /** Parallel daily arrays; null where the value is masked or unavailable (never 0). */
  returns?: {
    dates: string[];
    values: (number | null)[];
    /** @deprecated Prefer `l3_market_hr` — orthogonal L3 market-leg HR history. */
    l1: (number | null)[];
    /** @deprecated Prefer `l3_sector_hr`. */
    l2: (number | null)[];
    /** @deprecated Prefer `l3_subsector_hr`. */
    l3: (number | null)[];
    l3_market_hr?: (number | null)[];
    l3_sector_hr?: (number | null)[];
    l3_subsector_hr?: (number | null)[];
  };
  l3_decomposition?: {
    market_factor_etf: string;
    universe: string;
    dates: string[];
  };
  hedge_ratios?: {
    l1_market_hr: number | null;
    l2_market_hr: number | null;
    l2_sector_hr: number | null;
    l3_market_hr: number | null;
    l3_sector_hr: number | null;
    l3_subsector_hr: number | null;
    /** @deprecated Prefer `l1_market_hr`. */
    l1_market: number | null;
    /** @deprecated Prefer `l2_market_hr`. */
    l2_market: number | null;
    /** @deprecated Prefer `l2_sector_hr`. */
    l2_sector: number | null;
    /** @deprecated Prefer `l3_market_hr`. */
    l3_market: number | null;
    /** @deprecated Prefer `l3_sector_hr`. */
    l3_sector: number | null;
    /** @deprecated Prefer `l3_subsector_hr`. */
    l3_subsector: number | null;
  };
  hedge_levels?: HedgeLevelsBlock;
  full_metrics?: any;
  meta?: {
    market_etf: string;
    sector_etf: string;
    subsector_etf: string;
  };
}

export const dynamic = "force-dynamic";

async function getBatchItemCount(req: NextRequest): Promise<number | undefined> {
  try {
    const clone = req.clone();
    const body = await clone.json();
    return body.tickers?.length;
  } catch {
    return undefined;
  }
}

export const POST = withBilling(
  async (request: NextRequest, context: BillingContext) => {
    const origin = request.headers.get("origin");
    let rawBody: any;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid request body", message: "Expected JSON body" },
        { status: 400, headers: getCorsHeaders(origin) },
      );
    }

    const validation = BatchAnalyzeRequestSchema.safeParse(rawBody);

    if (!validation.success) {
      return NextResponse.json(
        {
          error: "Invalid request",
          message: validation.error.issues[0].message,
        },
        { status: 400, headers: getCorsHeaders(origin) },
      );
    }

    const {
      tickers,
      metrics,
      years,
      format: reqFormat,
    } = validation.data;

    const fetchStart = performance.now();

    const { count, error: countError } = await getSupabase()
      .from("symbols")
      .select("*", { count: "exact", head: true });
    console.log(
      `[Batch/analyze] symbols count: ${count}, error: ${countError?.message || "none"}`,
    );

    const results = await Promise.all(
      tickers.map((ticker) =>
        analyzeTicker(ticker.toUpperCase(), metrics, years, context.requestId),
      ),
    );

    const successCount = results.filter((r) => r.status === "success").length;
    // Bill only tickers that returned data; failed lookups are free.
    context.setBillableItemCount?.(successCount);
    const errorCount = results.filter((r) => r.status === "error").length;
    const metadata = await getRiskMetadata();

    const format =
      reqFormat === "parquet" || reqFormat === "csv" ? reqFormat : "json";

    if (format !== "json") {
      const fetchLatency = Math.round(performance.now() - fetchStart);
      const rows: Record<string, unknown>[] = [];

      // Determine which metric to export in tabular form.
      // Priority: full_metrics > hedge_ratios > returns (one row per ticker for
      // metrics/HR, one row per ticker-date for returns).
      const hasFullMetrics = metrics.includes("full_metrics");
      const hasHedgeRatios = metrics.includes("hedge_ratios");

      if (hasFullMetrics) {
        for (const r of results) {
          if (r.status === "success" && r.full_metrics) {
            rows.push({
              ticker: r.ticker,
              ...r.full_metrics,
              ...(r.ticker_reassigned ? { ticker_reassigned: true } : {}),
              ...(r.resolution_degraded ? { resolution_degraded: true } : {}),
            });
          }
        }
      } else if (hasHedgeRatios) {
        for (const r of results) {
          if (r.status === "success" && r.hedge_ratios) {
            rows.push({
              ticker: r.ticker,
              ...r.hedge_ratios,
              ...(r.ticker_reassigned ? { ticker_reassigned: true } : {}),
              ...(r.resolution_degraded ? { resolution_degraded: true } : {}),
            });
          }
        }
      } else {
        // Original returns-only export
        for (const r of results) {
          if (r.status === "success" && r.returns) {
            const { dates, values, l1, l2, l3 } = r.returns;
            for (let i = 0; i < (dates?.length ?? 0); i++) { // allow-default: length - missing date array has zero loop iterations
              rows.push({
                ticker: r.ticker,
                date: dates![i],
                ...(r.ticker_reassigned ? { ticker_reassigned: true } : {}),
                ...(r.resolution_degraded ? { resolution_degraded: true } : {}),
                gross_return: values?.[i] ?? null,
                l1: l1?.[i] ?? null,
                l2: l2?.[i] ?? null,
                l3: l3?.[i] ?? null,
                l3_market_hr: l1?.[i] ?? null,
                l3_sector_hr: l2?.[i] ?? null,
                l3_subsector_hr: l3?.[i] ?? null,
              });
            }
          }
        }
      }

      for (const r of results) {
        if (r.status !== "error") continue;
        rows.push({
          ticker: r.ticker,
          status: r.status,
          error_code: r.error_code,
          error: r.error,
          ...(r.refusal ? { reason: r.reason, refusal: JSON.stringify(r.refusal) } : {}),
          ...(r.resolution_degraded ? { resolution_degraded: true } : {}),
          ...(r.ticker_reassigned ? { ticker_reassigned: true } : {}),
        });
      }

      const metricLabel = hasFullMetrics ? "metrics" : hasHedgeRatios ? "hedge_ratios" : "returns";
      const filename = `batch_${metricLabel}_${tickers.length}tickers.${format}`;
      const response = await formatResponse({
        rows,
        format,
        filename,
        includeAllCsvColumns: results.some((r) => r.status === "error" || r.ticker_reassigned || r.resolution_degraded),
        extraHeaders: {
          ...getCorsHeaders(origin),
          "X-Data-Fetch-Latency-Ms": String(fetchLatency),
        } as Record<string, string>,
      });
      addMetadataHeaders(response, metadata);
      void dispatchWebhookEvent(context.userId, "batch.completed", {
        request_id: context.requestId,
        format,
        summary: {
          total: tickers.length,
          success: successCount,
          errors: errorCount,
        },
        ticker_count: tickers.length,
      }).catch((err) =>
        console.error("[Batch/analyze] webhook dispatch", err),
      );
      return response;
    }

    const fetchLatency = Math.round(performance.now() - fetchStart);
    const response = NextResponse.json({
      results: Object.fromEntries(results.map((r) => [r.ticker, r])),
      summary: {
        total: tickers.length,
        success: successCount,
        errors: errorCount,
      },
      _agent: { cost_usd: context.costUsd, request_id: context.requestId },
      _metadata: buildMetadataBody(metadata),
    }, {
      headers: {
        ...getCorsHeaders(origin),
        "X-Data-Fetch-Latency-Ms": String(fetchLatency),
      }
    });
    addMetadataHeaders(response, metadata);
    void dispatchWebhookEvent(context.userId, "batch.completed", {
      request_id: context.requestId,
      format: "json",
      summary: {
        total: tickers.length,
        success: successCount,
        errors: errorCount,
      },
      ticker_count: tickers.length,
    }).catch((err) => console.error("[Batch/analyze] webhook dispatch", err));
    return response;
  },
  {
    capabilityId: "batch-analysis",
    getItemCount: getBatchItemCount,
  },
);

// C.13: the TICKER_NORMALIZATIONS map that used to live here is gone. It
// carried `GOOG → GOOGL` — the OPPOSITE direction from the symbols endpoints,
// which project GOOGL onto GOOG — so one Alphabet holding could get different
// numbers depending on which endpoint answered. Share-class projections are
// now handled inside `resolveSymbolByTicker`, which routes through the single
// `resolveTicker` seam (lib/ticker-aliases.ts). The variations below are
// NOTATION-only guesses (dot/dash/suffix spellings of the same security) and
// never cross share classes.
function getTickerVariations(ticker: string): string[] {
  const variations = new Set<string>();
  variations.add(ticker);
  variations.add(ticker.toUpperCase());

  // Handle dot vs dash variations (e.g., BRK.B -> BRK-B)
  if (ticker.includes(".")) {
    variations.add(ticker.replace(".", "-"));
  }
  if (ticker.includes("-")) {
    variations.add(ticker.replace("-", "."));
  }

  // Handle common suffixes
  if (ticker.endsWith(".B")) {
    variations.add(ticker.replace(".B", "-B"));
    variations.add(ticker.replace(".B", "B"));
  }
  if (ticker.endsWith("-B")) {
    variations.add(ticker.replace("-B", ".B"));
    variations.add(ticker.replace("-B", "B"));
  }

  return Array.from(variations);
}

async function analyzeTicker(
  ticker: string,
  metrics: string[],
  years: number,
  requestId: string,
): Promise<PositionAnalysis> {
  const result: PositionAnalysis = { ticker, status: "success" };

  try {
    const variations = getTickerVariations(ticker);
    console.log(
      `[Batch/analyzeTicker] Looking up ${ticker}, trying variations:`,
      variations,
    );

    let symbolRecord: Awaited<ReturnType<typeof resolveSymbolByTicker>> = null;
    let foundVariation: string | null = null;

    // Try each variation with V3 DAL
    const refusals = new Map<string, TickerRefusal>();
    for (const variation of variations) {
      const resolved = await resolveSymbolByTicker(variation, { disclosing: true, refusals });
      if (refusals.has(variation)) break;
      if (resolved) {
        symbolRecord = resolved;
        foundVariation = variation;
        console.log(
          `[Batch/analyzeTicker] Found ${ticker} using variation ${variation}`,
        );
        break;
      }
    }

    if (!symbolRecord) {
      console.warn(
        `[Batch/analyzeTicker] Symbol not found for ticker ${ticker} (tried: ${variations.join(", ")})`,
      );
      result.status = "error";
      result.error_code = "symbol_not_found";
      result.error = `Symbol not found for ticker ${ticker}`;
      Object.assign(result, refusalFields(refusals.values().next().value));
      return result;
    }

    if (foundVariation && foundVariation !== ticker) {
      console.log(
        `[Batch/analyzeTicker] Found ${ticker} using variation ${foundVariation}`,
      );
    }

    console.log(
      `[Batch/analyzeTicker] Found symbol for ${ticker}: ${symbolRecord.symbol}`,
    );

    // Share-class disclosure (C.13): resolveSymbolByTicker reports when a
    // request was answered with a sibling class's series. Surface it here the
    // same way /api/data/symbols does, so a caller reconciling the two
    // endpoints sees one story.
    result.requested_ticker = ticker;
    result.is_modelled_class = symbolRecord.is_modelled_class !== false;
    if (symbolRecord.is_modelled_class === false) {
      result.modelled_ticker = symbolRecord.modelled_ticker;
      result.share_class = symbolRecord.share_class;
      result.modelled_share_class = symbolRecord.modelled_share_class;
    } else {
      result.modelled_ticker = null;
      result.share_class = null;
      result.modelled_share_class = null;
    }
    Object.assign(result, resolutionDisclosure(symbolRecord));

    if (metrics.includes("returns")) {
      const startDate = new Date();
      startDate.setFullYear(startDate.getFullYear() - years);

      const rows = await fetchHistory(symbolRecord.symbol, [
        "returns_gross",
        "l3_mkt_hr",
        "l3_sec_hr",
        "l3_sub_hr",
      ], {
        periodicity: "daily",
        startDate: startDate.toISOString().split("T")[0],
        orderBy: "asc",
      });

      const pivoted = pivotHistory(rows);

      result.returns = batchReturnsFromPivoted(pivoted);

      result.meta = {
        market_etf: "SPY",
        sector_etf: symbolRecord.sector_etf || "XLK",
        subsector_etf: symbolRecord.subsector_etf || symbolRecord.sector_etf || "XLK",
      };
    }

    if (metrics.includes("hedge_ratios") || metrics.includes("full_metrics")) {
      // Same semantics as GET /metrics/{ticker}: prefer security_history_latest, then
      // fetchHistory with a date that has all requested keys (not a single pivoted row
      // that may be sparse on the newest teo).
      const latestData = await fetchLatestMetricsWithFallback(
        symbolRecord.symbol,
        [
          // Core
          "vol_23d",
          "stock_var",
          // L1
          "l1_mkt_hr",
          "l1_mkt_er",
          "l1_res_er",
          // L2
          "l2_mkt_hr",
          "l2_sec_hr",
          "l2_mkt_er",
          "l2_sec_er",
          "l2_res_er",
          // L3
          "l3_mkt_hr",
          "l3_sec_hr",
          "l3_sub_hr",
          "l3_mkt_er",
          "l3_sec_er",
          "l3_sub_er",
          "l3_res_er",
          "lstar_rr",
          "lstar_level",
          // Hierarchical regression betas
          "l1_mkt_beta",
          "l2_sec_beta",
          "l3_sub_beta",
        ],
        "daily",
      );

      const m = latestData?.metrics;
      const teo = latestData?.teo ?? null;

      // ETFs (including the SPY / sector / subsector hedge instruments) resolve
      // in the symbol registry but carry no ERM3 decomposition. Report that as
      // an error rather than a "success" full of nulls, and do not bill it.
      if (!hasRiskMetrics(m)) {
        const isEtf = (symbolRecord.asset_type ?? "").toLowerCase() === "etf";
        result.status = "error";
        result.error_code = "no_risk_metrics";
        result.error = isEtf
          ? `${ticker} is an ETF. ETFs are hedge instruments, not modelled names, so there is no risk decomposition; use /etf-returns for its return series.`
          : `No risk metrics are available for ${ticker}.`;
        return result;
      }

      const sectorEtf = symbolRecord.sector_etf || null;
      const subsectorEtf =
        symbolRecord.subsector_etf || symbolRecord.sector_etf || null;
      let hedge_levelsBuilt: HedgeLevelsBlock | undefined;
      if (m) {
        const hedgeRec = computeHedgeRecommendationSnapshot({
        lstar_level: m.lstar_level,
          l1_mkt_hr: m.l1_mkt_hr ?? null,
          l2_mkt_hr: m.l2_mkt_hr ?? null,
          l2_sec_hr: m.l2_sec_hr ?? null,
          l3_mkt_hr: m.l3_mkt_hr ?? null,
          l3_sec_hr: m.l3_sec_hr ?? null,
          l3_sub_hr: m.l3_sub_hr ?? null,
          l2_sec_er: m.l2_sec_er ?? null,
          l3_sub_er: m.l3_sub_er ?? null,
          user_segment: DEFAULT_USER_SEGMENT,
        });
        hedge_levelsBuilt = buildHedgeLevels(
          m,
          {
            market_etf: "SPY",
            sector_etf: sectorEtf,
            subsector_etf: subsectorEtf,
          },
          {
            recommended_level: hedgeRec.recommended_hedge_level,
            statistical_lstar: hedgeRec.lstar,
            incomplete_levels: hedgeRec.incomplete_levels,
          },
        );
      }

      if (metrics.includes("hedge_ratios")) {
        result.hedge_ratios = {
          l1_market_hr: (m?.l1_mkt_hr ?? null) as number | null,
          l2_market_hr: (m?.l2_mkt_hr ?? null) as number | null,
          l2_sector_hr: (m?.l2_sec_hr ?? null) as number | null,
          l3_market_hr: (m?.l3_mkt_hr ?? null) as number | null,
          l3_sector_hr: (m?.l3_sec_hr ?? null) as number | null,
          l3_subsector_hr: (m?.l3_sub_hr ?? null) as number | null,
          l1_market: (m?.l1_mkt_hr ?? null) as number | null,
          l2_market: (m?.l2_mkt_hr ?? null) as number | null,
          l2_sector: (m?.l2_sec_hr ?? null) as number | null,
          l3_market: (m?.l3_mkt_hr ?? null) as number | null,
          l3_sector: (m?.l3_sec_hr ?? null) as number | null,
          l3_subsector: (m?.l3_sub_hr ?? null) as number | null,
        };
      }
      if (hedge_levelsBuilt) result.hedge_levels = hedge_levelsBuilt;
      if (metrics.includes("full_metrics")) {
        result.full_metrics = {
          ticker: symbolRecord.ticker,
          date: teo,
          // Same value as vol_23d; kept for existing callers.
          volatility: m?.vol_23d ?? null,
          vol_23d: m?.vol_23d ?? null,
          vol_252d_ann: annualizedVolFromDailyVariance(m?.stock_var),
          stock_var: m?.stock_var ?? null,
          // L1
          l1_mkt_hr: m?.l1_mkt_hr ?? null,
          l1_mkt_er: m?.l1_mkt_er ?? null,
          l1_res_er: m?.l1_res_er ?? null,
          // L2
          l2_mkt_hr: m?.l2_mkt_hr ?? null,
          l2_sec_hr: m?.l2_sec_hr ?? null,
          l2_mkt_er: m?.l2_mkt_er ?? null,
          l2_sec_er: m?.l2_sec_er ?? null,
          l2_res_er: m?.l2_res_er ?? null,
          // L3
          l3_mkt_hr: m?.l3_mkt_hr ?? null,
          l3_sec_hr: m?.l3_sec_hr ?? null,
          l3_sub_hr: m?.l3_sub_hr ?? null,
          l3_mkt_er: m?.l3_mkt_er ?? null,
          l3_sec_er: m?.l3_sec_er ?? null,
          l3_sub_er: m?.l3_sub_er ?? null,
          l3_res_er: m?.l3_res_er ?? null,
          lstar_rr: m?.lstar_rr ?? null,
          lstar_level: m?.lstar_level ?? null,
          // Hierarchical regression betas
          l1_mkt_beta: m?.l1_mkt_beta ?? null,
          l2_sec_beta: m?.l2_sec_beta ?? null,
          l3_sub_beta: m?.l3_sub_beta ?? null,
        };
      }

      if (!result.meta) {
        result.meta = {
          market_etf: "SPY",
          sector_etf: symbolRecord.sector_etf || "XLK",
          subsector_etf: symbolRecord.subsector_etf || symbolRecord.sector_etf || "XLK",
        };
      }
    }
  } catch (error) {
    console.error(`[Batch/analyzeTicker] Error for ${ticker}:`, error);
    result.status = "error";
    result.error_code = "internal_error";
    result.error = "Internal error analyzing this ticker.";
  }
  return result;
}
