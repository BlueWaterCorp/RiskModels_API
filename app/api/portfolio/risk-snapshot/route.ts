import { createHash } from "crypto";
import { rawFieldsServedTo } from "@/lib/data-license";
import { NextRequest, NextResponse } from "next/server";
import { withBilling, BillingContext } from "@/lib/agent/billing-middleware";
import { PRIVATE_REVALIDATE } from "@/lib/api/cache-control";
import { getBillingUserId } from "@/lib/agent/billing-user";
import {
  getCache,
  setCache,
  generateCacheKey,
  CACHE_TTL,
} from "@/lib/cache/redis";
import {
  isPortfolioRiskSnapshotCacheHit,
  type PortfolioRiskSnapshotCache,
} from "@/lib/cache/snapshot-payload-guards";
import {
  PortfolioRiskSnapshotRequestSchema,
  type PortfolioRiskSnapshotRequest,
} from "@/lib/api/schemas";
import { mergePositionsBySymbol, runPortfolioRiskComputation, type MissingWeightedPosition } from "@/lib/portfolio/portfolio-risk-core";
import { computeDiversificationMetrics, type DiversificationTickerMetrics } from "@/lib/portfolio/portfolio-diversification";
import { fetchEtfCorrelationMatrices } from "@/lib/portfolio/portfolio-diversification-etf-returns";
import { buildRiskSnapshotPdf } from "@/lib/portfolio/risk-snapshot-pdf";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import { addMetadataHeaders, buildMetadataBody } from "@/lib/dal/response-headers";
import { getCorsHeaders } from "@/lib/cors";
import { transitionFootnotes, transitionPositions, type PositionTransition } from "@/lib/identity/transition-positions";

export const dynamic = "force-dynamic";

const CAPABILITY_ID = "portfolio-risk-snapshot";

const CACHE_NS = "risk_snapshot_rmapi63";

type CachePayload = PortfolioRiskSnapshotCache;

function snapshotCacheKey(
  userId: string,
  rawPriceServed: boolean,
  raw: {
    positions: PortfolioRiskSnapshotRequest["positions"];
    title?: string;
    as_of_date?: string;
    positions_as_of?: string;
    format: string;
    include_diversification?: boolean;
    window_days?: number;
  },
) {
  const h = createHash("sha256")
    .update(JSON.stringify({ userId, rawPriceServed, ...raw }))
    .digest("hex");
  return generateCacheKey(CACHE_NS, h);
}

async function buildSnapshotResponse(
  request: PortfolioRiskSnapshotRequest,
  context: BillingContext,
  origin: string | null,
): Promise<NextResponse> {
  // ERM3-73: a book recorded on positions_as_of is read as of that date and carried to today's model data
  // through reviewed corporate-action events (a reused ticker, an ADS that became an ordinary share).
  // as_of_date is only the printed label and never triggers this step.
  let validation = request;
  let transitions: PositionTransition[] = [];
  let droppedPositions: MissingWeightedPosition[] = [];
  if (request.positions_as_of) {
    const t = await transitionPositions(request.positions, {
      heldOn: request.positions_as_of,
      asOf: new Date().toISOString().slice(0, 10),
    });
    validation = { ...request, positions: t.positions };
    transitions = t.transitions;
    const dropped = new Map(transitions.filter((transition) => transition.status === "dropped")
      .map((transition) => [transition.submitted_ticker, transition]));
    droppedPositions = request.positions.flatMap((p) => {
      const transition = dropped.get(p.ticker);
      return transition ? [{ ...p, reason: transition.outcome, error: transition.detail }] : [];
    });
  }
  const core = await runPortfolioRiskComputation(validation.positions, {
    timeSeries: false,
    years: 1,
    includeHedgeRatios: true,
    droppedPositions,
    rawPriceServed: rawFieldsServedTo(context.rawFieldsPermitted),
  });

  if (core.status === "invalid") {
    return NextResponse.json(
      {
        error: "No valid positions",
        message: validation.positions.length
          ? "None of the provided tickers could be resolved"
          : "Every position was removed by the dated-book transition; see transitions",
        errors: core.errors,
        ...(transitions.length ? { transitions } : {}),
      },
      { status: 400, headers: getCorsHeaders(origin) },
    );
  }

  if (core.status !== "ok") {
    return NextResponse.json(
      { error: "Unexpected portfolio state" },
      { status: 500, headers: getCorsHeaders(origin) },
    );
  }

  const metadata = await getRiskMetadata();
  const firstTicker = Object.keys(core.perTicker)[0];
  const teoLabel = firstTicker
    ? String(core.perTicker[firstTicker]?.teo ?? "")
    : "";
  const asOf =
    validation.as_of_date ?? (teoLabel || new Date().toISOString().split("T")[0]);
  const title = validation.title ?? "Portfolio";
  const footnotes = transitionFootnotes(transitions);
  if (core.errorsList.length) {
    const missing = new Set(core.errorsList.map((p) => p.ticker));
    const modelled = validation.positions.filter((p) => !missing.has(p.ticker) || p.ticker in core.perTicker).length;
    footnotes.unshift(`Partial: ${modelled} of ${request.positions.length} positions modelled`);
  }

  const portfolioRiskIndex: Record<string, unknown> = {
    variance_decomposition: {
      market: core.portfolioER.market,
      sector: core.portfolioER.sector,
      subsector: core.portfolioER.subsector,
      residual: core.portfolioER.residual,
      systematic: core.systematic,
    },
    portfolio_volatility_23d: core.portfolioVol,
    position_count: core.summary.resolved,
    er_coverage: core.erCoverage,
    volatility_coverage: core.volCoverage,
    aggregation: core.aggregation,
  };

  // Parallel Lstar-dispatched attribution: same shape as the fixed-L3 block
  // above, but with each name's ER pulled at the cascade depth Lstar
  // dispatched to (L1/L2/L3 per `lstar_level`). Names with a missing selected
  // level or an incomplete ER vector are dropped; `weight_covered` (an
  // absolute-weight ratio) and `dropped_count` surface that coverage.
  if (core.lstar_attribution) {
    portfolioRiskIndex.lstar_variance_decomposition = {
      market: core.lstar_attribution.market,
      sector: core.lstar_attribution.sector,
      subsector: core.lstar_attribution.subsector,
      residual: core.lstar_attribution.residual,
      systematic:
        core.lstar_attribution.market != null &&
        core.lstar_attribution.sector != null &&
        core.lstar_attribution.subsector != null
          ? core.lstar_attribution.market +
            core.lstar_attribution.sector +
            core.lstar_attribution.subsector
          : null,
      weight_covered: core.lstar_attribution.weight_covered,
      dropped_count: core.lstar_attribution.dropped_count,
      aggregation: core.lstar_attribution.aggregation,
      data_quality_flags: core.lstar_attribution.data_quality_flags,
    };
  }

  if (validation.include_diversification) {
    const tickerMetrics = new Map<string, DiversificationTickerMetrics>();
    const sectorEtfSet = new Set<string>();
    const subsectorEtfSet = new Set<string>();

    for (const [ticker, data] of Object.entries(core.perTicker)) {
      const d = data as Record<string, unknown>;
      const sectorEtf = (d.sector_etf as string) ?? null;
      const subsectorEtf = (d.subsector_etf as string) ?? null;
      tickerMetrics.set(ticker, {
        l3_mkt_er: (d.l3_mkt_er as number) ?? null,
        l3_sec_er: (d.l3_sec_er as number) ?? null,
        l3_sub_er: (d.l3_sub_er as number) ?? null,
        l3_res_er: (d.l3_res_er as number) ?? null,
        sector_etf: sectorEtf,
        subsector_etf: subsectorEtf,
      });
      if (sectorEtf) sectorEtfSet.add(sectorEtf);
      if (subsectorEtf) subsectorEtfSet.add(subsectorEtf);
    }

    const etfCorrelations = await fetchEtfCorrelationMatrices(
      [...sectorEtfSet],
      [...subsectorEtfSet],
      validation.window_days,
    );

    const diversification = computeDiversificationMetrics({
      positions: mergePositionsBySymbol(
        Array.from(core.weights, ([ticker, weight]) => ({ ticker, weight })),
        (t) => (core.perTicker[t]?.symbol as string | undefined) ?? null,
      ),
      tickerMetrics,
      etfCorrelations,
      windowDays: validation.window_days,
    });

    portfolioRiskIndex.diversification = diversification;
  }

  const jsonBody = {
    title,
    as_of: asOf,
    portfolio_risk_index: portfolioRiskIndex,
    ...(core.portfolio_hedge_levels
      ? { portfolio_hedge_levels: core.portfolio_hedge_levels }
      : {}),
    per_ticker: core.perTicker,
    summary: core.summary,
    data_quality_flags: core.data_quality_flags,
    ...(core.errorsList.length ? { partial: true, errors: core.errorsList, missing_positions: core.errorsList } : {}),
    ...(transitions.length ? { transitions } : {}),
    _agent: { cost_usd: context.costUsd, request_id: context.requestId },
    _metadata: buildMetadataBody(metadata),
  };

  if (validation.format === "json") {
    const res = NextResponse.json(jsonBody, {
      headers: {
        ...getCorsHeaders(origin),
        "X-Data-Fetch-Latency-Ms": String(core.fetchLatencyMs),
      },
    });
    addMetadataHeaders(res, metadata);
    return res;
  }

  if (validation.format === "png") {
    if (process.env.PLAYWRIGHT_PDF_ENABLED !== "true") {
      return NextResponse.json(
        {
          error: "PNG rendering unavailable",
          message:
            "PNG snapshots require Playwright. Set PLAYWRIGHT_PDF_ENABLED=true or use format=pdf.",
        },
        { status: 501, headers: getCorsHeaders(origin) },
      );
    }

    const { renderSnapshotPng } = await import(
      "@/lib/portfolio/playwright-png-worker"
    );
    const { toReportData } = await import(
      "@/lib/portfolio/risk-snapshot-pdf"
    );
    const reportData = toReportData({
      title,
      asOfLabel: String(asOf),
      data: core,
      footnotes,
    });
    const baseUrl =
      process.env.PLAYWRIGHT_BASE_URL ??
      `http://localhost:${process.env.PORT ?? 3000}`;

    const pngBytes = await renderSnapshotPng(reportData, baseUrl);

    const pngRes = new NextResponse(Buffer.from(pngBytes), {
      status: 200,
      headers: {
        ...getCorsHeaders(origin),
        "Content-Type": "image/png",
        "Content-Disposition": `inline; filename="risk-snapshot-${String(asOf).replace(/[^0-9-]/g, "")}.png"`,
        "X-Data-Fetch-Latency-Ms": String(core.fetchLatencyMs),
      },
    });
    addMetadataHeaders(pngRes, metadata);
    return pngRes;
  }

  const pdfBytes = await buildRiskSnapshotPdf({
    title,
    asOfLabel: String(asOf),
    data: core,
    footnotes,
  });

  const res = new NextResponse(Buffer.from(pdfBytes), {
    status: 200,
    headers: {
      ...getCorsHeaders(origin),
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="risk-snapshot-${String(asOf).replace(/[^0-9-]/g, "")}.pdf"`,
      "X-Data-Fetch-Latency-Ms": String(core.fetchLatencyMs),
    },
  });
  addMetadataHeaders(res, metadata);
  return res;
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const bodyText = await request.text();

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return NextResponse.json(
      { error: "Invalid request body", message: "Expected JSON body" },
      { status: 400, headers: getCorsHeaders(origin) },
    );
  }

  const pre = PortfolioRiskSnapshotRequestSchema.safeParse(parsed);
  if (!pre.success) {
    return NextResponse.json(
      { error: "Invalid request", message: pre.error.issues[0].message },
      { status: 400, headers: getCorsHeaders(origin) },
    );
  }

  const auth = await getBillingUserId(request, CAPABILITY_ID);
  if (!auth) {
    return NextResponse.json(
      {
        error: "Unauthorized",
        message: "Valid API key or authentication required",
      },
      { status: 401, headers: getCorsHeaders(origin) },
    );
  }

  const keyFields = {
    positions: pre.data.positions,
    title: pre.data.title,
    as_of_date: pre.data.as_of_date,
    positions_as_of: pre.data.positions_as_of,
    format: pre.data.format,
    include_diversification: pre.data.include_diversification,
    window_days: pre.data.window_days,
  };
  const key = snapshotCacheKey(auth.userId, rawFieldsServedTo(auth.rawFieldsPermitted), keyFields);

  const hit = pre.data.no_cache || !auth.capabilityAllowed ? null : await getCache<CachePayload>(key);
  if (isPortfolioRiskSnapshotCacheHit(hit)) {
    if (hit.kind === "json") {
      return new NextResponse(hit.body, {
        status: 200,
        headers: {
          ...getCorsHeaders(origin),
          "Content-Type": hit.contentType,
          "X-API-Cost-USD": "0",
          "X-Cache": "HIT",
          "Cache-Control": PRIVATE_REVALIDATE,
        },
      });
    }
    if (hit.kind === "png") {
      return new NextResponse(Buffer.from(hit.base64, "base64"), {
        status: 200,
        headers: {
          ...getCorsHeaders(origin),
          "Content-Type": "image/png",
          "Content-Disposition": 'inline; filename="risk-snapshot-cached.png"',
          "X-API-Cost-USD": "0",
          "X-Cache": "HIT",
          "Cache-Control": PRIVATE_REVALIDATE,
        },
      });
    }
    return new NextResponse(Buffer.from(hit.base64, "base64"), {
      status: 200,
      headers: {
        ...getCorsHeaders(origin),
        "Content-Type": "application/pdf",
        "Content-Disposition": 'attachment; filename="risk-snapshot-cached.pdf"',
        "X-API-Cost-USD": "0",
        "X-Cache": "HIT",
        "Cache-Control": PRIVATE_REVALIDATE,
      },
    });
  }

  const req2 = new NextRequest(request.url, {
    method: "POST",
    headers: request.headers,
    body: bodyText,
  });

  return withBilling(
    (req, context) =>
      buildSnapshotResponse(
        pre.data,
        context,
        req.headers.get("origin"),
      ),
    {
      capabilityId: CAPABILITY_ID,
      onSettled: async (res, context) => {
        // Store under the permission this response was built with, which can differ
        // from the lookup's if billing authenticated the request another way.
        const storeKey = snapshotCacheKey(context.userId, rawFieldsServedTo(context.rawFieldsPermitted), keyFields);
        if (pre.data.format === "json") {
          const body = await res.clone().text();
          await setCache(
            storeKey,
            {
              kind: "json",
              body,
              contentType:
                res.headers.get("content-type") ?? "application/json",
            },
            CACHE_TTL.HISTORICAL,
          );
        } else if (pre.data.format === "pdf") {
          const buf = new Uint8Array(await res.clone().arrayBuffer());
          await setCache(
            storeKey,
            {
              kind: "pdf",
              base64: Buffer.from(buf).toString("base64"),
            },
            CACHE_TTL.HISTORICAL,
          );
        } else if (pre.data.format === "png") {
          const buf = new Uint8Array(await res.clone().arrayBuffer());
          await setCache(
            storeKey,
            {
              kind: "png",
              base64: Buffer.from(buf).toString("base64"),
            },
            CACHE_TTL.HISTORICAL,
          );
        }
      },
    },
  )(req2);
}

export async function OPTIONS(request: NextRequest) {
  const origin = request.headers.get("origin");
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(origin),
  });
}
