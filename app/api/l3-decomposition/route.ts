import { refusalFields, type TickerRefusal } from "@/lib/identity/ticker-policy";
import { NextRequest, NextResponse } from "next/server";
import { withBilling, BillingContext } from "@/lib/agent/billing-middleware";
import {
  getL3DecompositionService,
  toL3DecompositionPublicBody,
} from "@/lib/risk/l3-decomposition-service";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import {
  addMetadataHeaders,
  buildAgentBody,
  buildMetadataBody,
  EMPTY_HISTORY_DATA_WARNING,
} from "@/lib/dal/response-headers";
import { L3DecompositionRequestSchema } from "@/lib/api/schemas";
import { getCorsHeaders } from "@/lib/cors";
import { parseFormat, formatResponse } from "@/lib/api/format-response";

export const runtime = "nodejs";

/**
 * Classify a thrown error into a stable telemetry class so 500s carry a
 * useful signal and can be triaged without log-diving.
 */
function classifyL3Error(message: string): string {
  const m = message.toLowerCase();
  if (m.includes("zarr") || m.includes("gcs")) return "zarr_read_failed";
  if (m.includes("registry") || m.includes("metric_key")) return "registry_resolve_failed";
  if (m.includes("supabase") || m.includes("postgres")) return "supabase_query_failed";
  if (m.includes("timeout") || m.includes("aborted")) return "upstream_timeout";
  if (m.includes("network") || m.includes("econnreset")) return "network_error";
  return "internal_error";
}

export const GET = withBilling(
  async (request: NextRequest, context: BillingContext) => {
    const { searchParams } = new URL(request.url);
    const origin = request.headers.get("origin");

    const validation = L3DecompositionRequestSchema.safeParse({
      ticker: searchParams.get("ticker"),
      market_factor_etf: searchParams.get("market_factor_etf") || "SPY",
      years: searchParams.get("years") || "1",
    });

    if (!validation.success) {
      return NextResponse.json(
        {
          error: "Invalid request",
          message: validation.error.issues[0].message,
        },
        { status: 400, headers: getCorsHeaders(origin) },
      );
    }

    const { ticker, market_factor_etf, years } = validation.data;

    try {
      const fetchStart = performance.now();
      const service = getL3DecompositionService();
      const refusals = new Map<string, TickerRefusal>();
      const result = await service.getDecomposition(ticker, market_factor_etf, {
        refusals,
        years,
      });

      if (!result) {
        return NextResponse.json({ error: "Not found", ...refusalFields(refusals.get(ticker)) }, { status: 404 });
      }

      const publicBody = toL3DecompositionPublicBody(result);

      const metadata = await getRiskMetadata();
      const fetchLatency = Math.round(performance.now() - fetchStart);

      const format = parseFormat(searchParams, request.headers.get("accept"));
      if (format !== "json") {
        // Pivot parallel arrays into rows (semantic field names per OpenAPI)
        const resultAny = publicBody as unknown as Record<string, unknown>;
        const dates = resultAny.dates as string[];
        const csvRows = dates.map((date: string, i: number) => {
          const row: Record<string, unknown> = { ticker, date };
          for (const [key, val] of Object.entries(resultAny)) {
            if (key === "ticker" || key === "dates") continue;
            if (Array.isArray(val)) row[key] = (val as unknown[])[i];
          }
          return row;
        });
        return formatResponse({
          rows: csvRows,
          format,
          filename: `${ticker}_l3_decomposition.csv`,
          extraHeaders: getCorsHeaders(origin) as Record<string, string>,
        });
      }

      const d = publicBody.dates;
      const histRange: [string, string] | undefined =
        d.length > 0 ? [d[0]!, d[d.length - 1]!] : undefined;

      const response = NextResponse.json({
        ...publicBody,
        _metadata: buildMetadataBody(metadata, {
          data_source: "zarr",
          range: histRange,
          history_row_count: d.length,
          ...(d.length === 0 ? { data_warning: EMPTY_HISTORY_DATA_WARNING } : {}),
        }),
        _agent: buildAgentBody({
          request_id: context.requestId,
          cost_usd: context.costUsd,
        }),
      }, {
        headers: {
          ...getCorsHeaders(origin),
          "X-Data-Fetch-Latency-Ms": String(fetchLatency),
        }
      });
      addMetadataHeaders(response, metadata);
      return response;
    } catch (e) {
      const errMessage = e instanceof Error ? e.message : String(e);
      const errClass = classifyL3Error(errMessage);
      console.error(
        `[L3 Decomposition] ${errClass} for ticker=${ticker} years=${years}:`,
        errMessage,
      );
      return NextResponse.json(
        {
          error: "Internal Error",
          error_class: errClass,
          message: errMessage,
          request_id: context.requestId,
        },
        { status: 500, headers: getCorsHeaders(origin) },
      );
    }
  },
  { capabilityId: "l3-decomposition" },
);
