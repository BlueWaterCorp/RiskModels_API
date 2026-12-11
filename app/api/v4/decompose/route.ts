import { NextRequest, NextResponse } from "next/server";
import { getCorsHeaders } from "@/lib/cors";
import { withBilling, BillingContext } from "@/lib/agent/billing-middleware";
import {
  resolveSymbolByTicker,
  fetchLatestMetricsWithFallback,
} from "@/lib/dal/risk-engine-v3";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import {
  addMetadataHeaders,
  buildMetadataBody,
} from "@/lib/dal/response-headers";
import { DecomposeV4RequestSchema } from "@/lib/api/schemas";

/**
 * POST /api/v4/decompose — named-block position decomposition.
 *
 * `market + industry(sector, subsector) + residual = 1`, the L3 attribution, with
 * the market and industry blocks ETF-hedgeable. `residual.split` divides the
 * residual into a size/value `style` share and the `stock_specific` remainder.
 * It is served only when the two add back to the residual (within
 * SPLIT_TOLERANCE); otherwise it is null and `split_status` says why. Nothing
 * from the split feeds the hedge ratios.
 *
 * Legacy flat shape stays at POST /api/decompose. Same billing profile.
 */

const MARKET_ETF = "SPY";
const ER_SUM_TOLERANCE = 0.01;
// The split is computed every 21 sessions while the residual is daily, so the
// two drift apart between refreshes; past this gap the split is withheld.
const SPLIT_TOLERANCE = 0.005;

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}


/** Sum that stays null only when every operand is null. */
function sumDefined(...vals: (number | null)[]): number | null {
  const present = vals.filter((v): v is number => v !== null);
  return present.length ? present.reduce((a, b) => a + b, 0) : null;
}

export const POST = withBilling(
  async (request: NextRequest, _context: BillingContext) => {
    const origin = request.headers.get("origin");
    const corsHeaders = getCorsHeaders(origin);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON body" },
        { status: 400, headers: corsHeaders },
      );
    }

    const validation = DecomposeV4RequestSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        {
          error: "Malformed request",
          message: validation.error.issues[0].message,
        },
        { status: 400, headers: corsHeaders },
      );
    }

    const { ticker, basis } = validation.data;

    try {
      const symbolRecord = await resolveSymbolByTicker(ticker);
      if (!symbolRecord) {
        const metadata = await getRiskMetadata();
        const response = NextResponse.json(
          { error: "Symbol not found" },
          { status: 404, headers: corsHeaders },
        );
        addMetadataHeaders(response, metadata);
        return response;
      }

      const latestData = await fetchLatestMetricsWithFallback(
        symbolRecord.symbol,
        [
          // explained-variance shares (L3 cascade)
          "l3_mkt_er",
          "l3_sec_er",
          "l3_sub_er",
          "l3_res_er",
          // hedge ratios → hedge notionals
          "l3_mkt_hr",
          "l3_sec_hr",
          "l3_sub_hr",
          // regression betas (Supabase latest — distinct from hedge ratios)
          "l1_mkt_beta",
          "l2_sec_beta",
          "l3_sub_beta",
          // size/value split of the L3 residual
          "style_er_l3",
          "stock_specific_er_l3",
        ],
        "daily",
      );

      if (!latestData) {
        const metadata = await getRiskMetadata();
        const response = NextResponse.json(
          { error: "No metrics found" },
          { status: 404, headers: corsHeaders },
        );
        addMetadataHeaders(response, metadata);
        return response;
      }

      const metadata = await getRiskMetadata();
      const m = latestData.metrics;

      const sectorEtf = symbolRecord.sector_etf ?? null;
      const subsectorEtf =
        symbolRecord.subsector_etf ?? symbolRecord.sector_etf ?? null;

      const marketEv = num(m.l3_mkt_er);
      const sectorEv = num(m.l3_sec_er);
      const subsectorEv = num(m.l3_sub_er);
      const residualEv = num(m.l3_res_er);

      const styleEv = num(m.style_er_l3);
      const stockSpecificEv = num(m.stock_specific_er_l3);
      const splitReconciles =
        residualEv !== null &&
        styleEv !== null &&
        stockSpecificEv !== null &&
        Math.abs(styleEv + stockSpecificEv - residualEv) <= SPLIT_TOLERANCE;
      const splitStatus = splitReconciles
        ? "reconciled"
        : styleEv === null || stockSpecificEv === null || residualEv === null
          ? "unavailable"
          : "not_reconciled";

      const decomposition = {
        market: {
          factor: MARKET_ETF,
          beta: num(m.l1_mkt_beta),
          explained_variance: marketEv,
          hedge_notional_per_1_long: num(m.l3_mkt_hr),
          hedgeable: true,
        },
        industry: {
          explained_variance: sumDefined(sectorEv, subsectorEv),
          hedgeable: true,
          layers: {
            sector: {
              etf: sectorEtf,
              beta: num(m.l2_sec_beta),
              explained_variance: sectorEv,
              hedge_notional_per_1_long: num(m.l3_sec_hr),
            },
            subsector: {
              etf: subsectorEtf,
              beta: num(m.l3_sub_beta),
              explained_variance: subsectorEv,
              hedge_notional_per_1_long: num(m.l3_sub_hr),
            },
          },
        },
        residual: {
          explained_variance: residualEv,
          hedgeable: false,
          split: splitReconciles
            ? {
                style: { explained_variance: styleEv },
                stock_specific: { explained_variance: stockSpecificEv },
              }
            : null,
          split_status: splitStatus,
        },
      };

      // Partition sanity: market + sector + subsector + residual = 1.
      const parts = [marketEv, sectorEv, subsectorEv, residualEv];
      const erPopulated = parts.some((p) => p !== null);
      const erComplete = parts.every((part): part is number => part !== null);
      const erSum = erComplete ? parts.reduce((sum, part) => sum + part, 0) : null;
      const dataQualityFlags = erComplete ? [] : ["er_inputs_incomplete"];
      if (erSum != null && Math.abs(erSum - 1) > ER_SUM_TOLERANCE) {
        console.warn(
          `[v4/decompose] ER sum off from 1 for ${ticker}: ${erSum.toFixed(4)}`,
        );
      }

      const factors = [MARKET_ETF];
      for (const etf of [sectorEtf, subsectorEtf]) {
        if (etf && !factors.includes(etf)) factors.push(etf);
      }

      const responseBody = {
        ticker: symbolRecord.ticker,
        symbol: symbolRecord.symbol,
        basis,
        data_as_of: metadata.data_as_of,
        teo: latestData.teo,
        decomposition,
        data_quality_flags: dataQualityFlags,
        _metadata: buildMetadataBody(metadata, { factors }),
        _data_health: {
          er_populated: erPopulated,
          er_complete: erComplete,
          er_sum: erSum,
        },
      };

      const response = NextResponse.json(responseBody, {
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
        },
      });
      addMetadataHeaders(response, metadata);
      return response;
    } catch (error) {
      console.error(`[v4/decompose] Exception for ${ticker}:`, error);
      const metadata = await getRiskMetadata().catch(() => null);
      const response = NextResponse.json(
        { error: "Internal server error" },
        { status: 500, headers: corsHeaders },
      );
      if (metadata) addMetadataHeaders(response, metadata);
      return response;
    }
  },
  { capabilityId: "decompose-position" },
);
