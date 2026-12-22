import { refusalFields } from "@/lib/identity/ticker-policy";
import { rawFieldsServedTo } from "@/lib/data-license";
import { createHash } from "crypto";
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
import { isRasterSnapshotCacheHit } from "@/lib/cache/snapshot-payload-guards";
import { TickerSchema } from "@/lib/api/schemas";
import { runPortfolioRiskComputation } from "@/lib/portfolio/portfolio-risk-core";
import { buildRiskSnapshotPdfBytes } from "@/lib/portfolio/risk-snapshot-pdf";
import { loadPeerVarianceBar } from "@/lib/portfolio/snapshot-peer-bar";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import { addMetadataHeaders } from "@/lib/dal/response-headers";
import { getCorsHeaders } from "@/lib/cors";

export const dynamic = "force-dynamic";

const CAPABILITY_ID = "portfolio-risk-snapshot";

type PdfCache = { base64: string };

function singleTickerPdfKey(userId: string, ticker: string, rawPriceServed: boolean) {
  const h = createHash("sha256")
    .update(JSON.stringify({ userId, rawPriceServed, ticker: ticker.toUpperCase() }))
    .digest("hex");
  // _v6: ten largest peer tickers under the equal-weighted cohort bar.
  return generateCacheKey("risk_snapshot_pdf_ticker_v9", h);
}

async function buildSingleTickerPdf(
  ticker: string,
  context: BillingContext,
  origin: string | null,
): Promise<NextResponse> {
  const core = await runPortfolioRiskComputation(
    [{ ticker, weight: 1 }],
    {
      timeSeries: false,
      years: 1,
      includeHedgeRatios: true,
      rawPriceServed: rawFieldsServedTo(context.rawFieldsPermitted),
    },
  );

  if (core.status === "invalid") {
    return NextResponse.json(
      {
        error: "Ticker not found",
        message: "Could not resolve symbol for ticker",
        errors: core.errors,
        ...refusalFields(core.errors[0]?.refusal),
      },
      { status: 404, headers: getCorsHeaders(origin) },
    );
  }

  if (core.status !== "ok") {
    return NextResponse.json(
      { error: "Unexpected portfolio state" },
      { status: 500, headers: getCorsHeaders(origin) },
    );
  }

  const metadata = await getRiskMetadata();
  const asOf =
    (core.perTicker[ticker]?.teo as string | undefined) ??
    new Date().toISOString().split("T")[0];

  const pdfBytes = await buildRiskSnapshotPdfBytes({
    title: `${ticker} — risk snapshot`,
    asOfLabel: String(asOf),
    data: core,
    peerBar: await loadPeerVarianceBar(
      ticker,
      (core.perTicker[ticker] ?? {}) as Record<string, unknown>,
    ),
  });

  const res = new NextResponse(Buffer.from(pdfBytes), {
    status: 200,
    headers: {
      ...getCorsHeaders(origin),
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${ticker}-risk-snapshot.pdf"`,
    },
  });
  addMetadataHeaders(res, metadata);
  return res;
}

export async function GET(
  request: NextRequest,
  segmentData: { params: Promise<{ ticker: string }> },
) {
  const origin = request.headers.get("origin");
  const { ticker: rawTicker } = await segmentData.params;
  const parsed = TickerSchema.safeParse(rawTicker);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid ticker", message: parsed.error.issues[0].message },
      { status: 400, headers: getCorsHeaders(origin) },
    );
  }
  const ticker = parsed.data;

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

  const key = singleTickerPdfKey(auth.userId, ticker, rawFieldsServedTo(auth.rawFieldsPermitted));
  const hit = !auth.capabilityAllowed ? null : await getCache<PdfCache>(key);
  if (isRasterSnapshotCacheHit(hit)) {
    return new NextResponse(Buffer.from(hit.base64, "base64"), {
      status: 200,
      headers: {
        ...getCorsHeaders(origin),
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${ticker}-risk-snapshot.pdf"`,
        "X-API-Cost-USD": "0",
        "X-Cache": "HIT",
        "Cache-Control": PRIVATE_REVALIDATE,
      },
    });
  }

  const url = new URL(request.url);
  const req2 = new NextRequest(url.toString(), {
    method: "GET",
    headers: request.headers,
  });

  return withBilling(
    (req, context) =>
      buildSingleTickerPdf(ticker, context, req.headers.get("origin")),
    {
      capabilityId: CAPABILITY_ID,
      onSettled: async (res, context) => {
        // Store under the permission this response was built with.
        const storeKey = singleTickerPdfKey(context.userId, ticker, rawFieldsServedTo(context.rawFieldsPermitted));
        const buf = new Uint8Array(await res.clone().arrayBuffer());
        await setCache(
          storeKey,
          { base64: Buffer.from(buf).toString("base64") },
          CACHE_TTL.HISTORICAL,
        );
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
