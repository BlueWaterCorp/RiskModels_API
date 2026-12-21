import { wrongRegistryLabel } from "@/lib/identity/ticker-policy";
import { refusalFields, type TickerRefusal } from "@/lib/identity/ticker-policy";
import { NextRequest, NextResponse } from "next/server";
import { getCorsHeaders } from "@/lib/cors";
import { extractApiKey } from "@/lib/agent/api-keys";
import { authenticateRequest } from "@/lib/supabase/auth-helper";
import { searchTickers } from "@/lib/dal/ticker-search";
import { fetchTradingCalendar } from "@/lib/dal/risk-engine-v3";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolutionDisclosure } from "@/lib/dal/resolution-disclosure";

type TickerMetadata = { name: string; sector?: string; sector_etf?: string; subsector_etf?: string };

// ERM3-41: sector_etf / subsector_etf are the symbols registry's BW taxonomy labels (the hedge ETFs of the
// security's BW sector and the primary ETF of its BW industry), the labels the model's L2 / L3 hedges use.
function metadataFromSymbolsRow(m: any): TickerMetadata {
  return {
    name: m.name || m.metadata?.company_name || m.ticker,
    sector: m.metadata?.sector || m.metadata?.gics_sector_name,
    sector_etf: m.sector_etf ?? m.metadata?.sector_etf ?? undefined,
    subsector_etf: m.subsector_etf ?? m.metadata?.subsector_etf ?? undefined,
  };
}

// security_master.subsector_etfs is a JSON list in text ('["SMH"]'); the response carries the bare ticker.
function firstSubsectorEtf(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return typeof parsed[0] === "string" ? parsed[0] : undefined;
  } catch {
    // not JSON: a bare ticker
  }
  return /^[A-Z0-9.-]+$/i.test(raw.trim()) ? raw.trim().toUpperCase() : undefined;
}

// Enrich metadata with company_name from security_master when symbols lacks it; the security master fills an ETF
// label only where the registry has none (both carry the BW taxonomy labels since ERM3-41)
async function enrichMetadataFromSecurityMaster(
  metadataMap: Record<string, TickerMetadata>,
  tickers: string[],
  // The full list fails rather than showing a ticker in place of a name it could not read.
  strict = false,
): Promise<Record<string, TickerMetadata>> {
  const needEnrich = tickers.filter(
    (t) => metadataMap[t] && metadataMap[t].name === t,
  );
  if (needEnrich.length === 0) return metadataMap;
  try {
    const admin = createAdminClient();
    // 500 tickers per request keeps the query URL short.
    const batches: string[][] = [];
    for (let i = 0; i < needEnrich.length; i += 500) batches.push(needEnrich.slice(i, i + 500));
    const results = await Promise.all(
      batches.map((batch) =>
        admin
          .from("security_master")
          .select("ticker, company_name, sector_etf, subsector_etfs")
          .in("ticker", batch)
          .is("valid_to", null),
      ),
    );
    const failed = results.find((r) => r.error)?.error;
    if (failed) throw new Error(`security_master names: ${failed.message}`);
    const data = results.flatMap((r) => r.data ?? []);
    if (data.length > 0) {
      const updated = { ...metadataMap };
      (data as any[]).forEach((r) => {
        if (r.company_name && updated[r.ticker]) {
          updated[r.ticker] = {
            ...updated[r.ticker],
            name: r.company_name,
            sector_etf: updated[r.ticker].sector_etf ?? r.sector_etf ?? undefined,
            subsector_etf: updated[r.ticker].subsector_etf ?? firstSubsectorEtf(r.subsector_etfs),
          };
        }
      });
      return updated;
    }
  } catch (error) {
    if (strict) throw error;
  }
  return metadataMap;
}

// Any origin may read the keyed answer, as before. "*" also stops browsers from
// sending cookies cross-origin, so only a key works from another site.
const KEYED_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
  // Never in a shared cache: it would answer callers without a key.
  "Cache-Control": "private, no-store",
};

/**
 * Every row of `symbols`. The database returns at most 10,000 rows per request
 * whatever is asked, so read on, after the last id seen, until an empty page. A
 * failed page throws: a partial list would look complete.
 */
async function fetchAllSymbols(includeMetadata: boolean): Promise<any[]> {
  const admin = createAdminClient();
  const columns = includeMetadata ? "symbol, ticker, name, sector_etf, subsector_etf, metadata" : "symbol, ticker";
  const rows: any[] = [];
  for (;;) {
    let page = admin.from("symbols").select(columns).order("symbol", { ascending: true }).limit(10_000);
    if (rows.length > 0) page = page.gt("symbol", rows[rows.length - 1].symbol);
    const { data, error } = await page;
    if (error) throw new Error(`symbols page after ${rows.length} rows: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
  }
  if (rows.length === 0) throw new Error("symbols returned no rows");
  return rows.filter((r) => r.ticker && !wrongRegistryLabel(r.ticker.toUpperCase().trim(), r.symbol));
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: KEYED_HEADERS });
}

/** Null when the caller has a valid key or session, otherwise the refusal to send. */
async function refuseWithoutKey(request: NextRequest): Promise<NextResponse | null> {
  // The auth helper reads only "Authorization: Bearer"; the metered routes also
  // take X-API-Key, and the scheme is case-insensitive.
  const headers = new Headers(request.headers);
  const key =
    extractApiKey(request) ?? /^bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1]?.trim();
  if (key) headers.set("authorization", `Bearer ${key}`);
  const { user, error, serverError } = await authenticateRequest(new Request(request.url, { headers }));
  if (user && !error) return null;

  if (serverError) {
    return NextResponse.json(
      { error: "Authentication temporarily unavailable" },
      { status: 500, headers: KEYED_HEADERS },
    );
  }
  if (error?.startsWith("Rate limit exceeded")) {
    return NextResponse.json(
      { error: "RATE_LIMIT_EXCEEDED", message: error, code: 429 },
      { status: 429, headers: { ...KEYED_HEADERS, "Retry-After": "60" } },
    );
  }
  return NextResponse.json(
    {
      error: "Unauthorized",
      message:
        "The full ticker list with names and sectors needs an API key or a signed-in session: https://riskmodels.app/get-key. " +
        "search, mag7 and the plain symbol list need none.",
    },
    { status: 401, headers: KEYED_HEADERS },
  );
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const arrayName = searchParams.get("array") || "ticker"; // 'ticker' | 'teo'
  const searchQuery = searchParams.get("search"); // Search by ticker or company name
  const mag7Only = searchParams.get("mag7") === "true"; // Limit to Magnificent 7 for landing page
  const origin = request.headers.get("origin");
  const includeMetadata = searchParams.get("include_metadata") === "true"; // Include company names and sectors

  // 0) Ticker search by name or symbol — shared DAL with chat tool search_tickers
  if (searchQuery) {
    try {
      const upperSearch = searchQuery.toUpperCase().trim();
      const refusals = new Map<string, TickerRefusal>();
      const rows = await searchTickers(searchQuery, true, refusals);
      const refusal = refusals.get(upperSearch);

      const exact = rows.find((r) => r.ticker === upperSearch);
      if (exact) {
        return NextResponse.json(
          {
            ticker: upperSearch,
            // Disclosed only when the ticker's most recent holder answers
            // (no live security holds it) — see TickerSearchRow.
            ...resolutionDisclosure(exact),
          },
          {
            headers: {
              ...getCorsHeaders(origin),
              "Content-Type": "application/json",
            },
          },
        );
      }

      if (rows.length > 0) {
        return NextResponse.json(
          {
            ticker: rows[0].ticker,
            ...refusalFields(refusal),
            suggestions: rows.map((m) => ({
              ticker: m.ticker,
              company_name: m.name || m.ticker,
              sector: m.sector,
            })),
          },
          {
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Content-Type": "application/json",
            },
          },
        );
      }

      return NextResponse.json(
        { ticker: upperSearch, ...refusalFields(refusal) },
        {
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Content-Type": "application/json",
          },
        },
      );
    } catch {
      return NextResponse.json(
        { ticker: searchQuery.toUpperCase().trim() },
        {
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Content-Type": "application/json",
          },
        },
      );
    }
  }

  // 1) Ticker list
  if (arrayName === "ticker") {
    try {
      // Fast path: Return only Magnificent 7 for landing page (skip database queries)
      if (mag7Only) {
        // GOOG, not GOOGL: the symbols registry carries Alphabet under GOOG (GOOGL resolves to it
        // through the share-class sibling seam), so a GOOGL entry gets no metadata row.
        const mag7Tickers = [
          "AAPL",
          "MSFT",
          "GOOG",
          "AMZN",
          "NVDA",
          "META",
          "TSLA",
        ];

        // If metadata requested, fetch from symbols
        if (includeMetadata) {
          const { data: metadata, error: metaError } = await createAdminClient()
            .from("symbols")
            .select("ticker, name, sector_etf, subsector_etf, metadata")
            .in("ticker", mag7Tickers);

          if (!metaError && metadata) {
            let metadataMap = Object.fromEntries(
              (metadata as any[]).map((m) => [m.ticker, metadataFromSymbolsRow(m)]),
            );
            metadataMap = await enrichMetadataFromSecurityMaster(
              metadataMap,
              mag7Tickers,
            );

            return NextResponse.json(
              { tickers: mag7Tickers, metadata: metadataMap },
              {
                headers: {
                  ...getCorsHeaders(origin),
                  "Content-Type": "application/json",
                  "Cache-Control":
                    "public, s-maxage=300, stale-while-revalidate=600",
                },
              },
            );
          }
        }

        return NextResponse.json(
          { tickers: mag7Tickers },
          {
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Content-Type": "application/json",
              "Cache-Control":
                "public, s-maxage=300, stale-while-revalidate=600",
            },
          },
        );
      }

      // The whole universe with company names and sectors needs an API key or a signed-in user
      // (RMAPI-10). Search, mag7, trading dates and the bare symbol list stay open.
      if (includeMetadata) {
        const refusal = await refuseWithoutKey(request);
        if (refusal) return refusal;
      }

      const rows = await fetchAllSymbols(includeMetadata);
      const byTicker = new Map(rows.map((r) => [r.ticker.toUpperCase().trim(), r]));
      const tickers = [...byTicker.keys()].sort();

      if (includeMetadata && tickers.length > 0) {
        let metadataMap: Record<string, TickerMetadata> = Object.fromEntries(
          [...byTicker].map(([t, r]) => [t, metadataFromSymbolsRow(r)]),
        );

        metadataMap = await enrichMetadataFromSecurityMaster(
          metadataMap,
          tickers,
          true,
        );

        return NextResponse.json(
          { tickers, metadata: metadataMap },
          {
            headers: {
              ...KEYED_HEADERS,
              "Content-Type": "application/json",
            },
          },
        );
      }

      return NextResponse.json(
        { tickers },
        {
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Content-Type": "application/json",
            "Cache-Control": includeMetadata
              ? KEYED_HEADERS["Cache-Control"]
              : "public, s-maxage=300, stale-while-revalidate=600",
          },
        },
      );
    } catch (error) {
      console.error("[Tickers API] array branch failed:", error);
      return NextResponse.json(
        { error: "Internal server error" },
        { status: 500 },
      );
    }
  }

  // 2) Time index (teo) - prefer trading_calendar, fall back to symbols.latest_teo.
  // security_history is no longer a source as of the pure-Zarr SSOT cutover.
  try {
    let uniqueDates: string[] = [];

    const calendarDates = await fetchTradingCalendar("daily");
    if (calendarDates.length > 0) {
      uniqueDates = calendarDates;
    }

    if (uniqueDates.length === 0) {
      const { data: symbolDates } = (await (createAdminClient()
        .from("symbols")
        .select("latest_teo")
        .not("latest_teo", "is", null)
        .order("latest_teo", { ascending: true }) as any));

      if (symbolDates && (symbolDates as any[]).length > 0) {
        uniqueDates = Array.from(new Set((symbolDates as any[]).map((r: { latest_teo: string }) => r.latest_teo))).sort();
      }
    }

    if (uniqueDates.length === 0) {
      return NextResponse.json(
        { error: "No dates found in Supabase" },
        { status: 500 },
      );
    }
    const epoch2007 = new Date("2007-01-01").getTime();
    const MS_PER_DAY = 24 * 60 * 60 * 1000;

    const teo = uniqueDates.map((dateStr) => {
      const date = new Date(dateStr);
      return Math.floor((date.getTime() - epoch2007) / MS_PER_DAY);
    });

    return NextResponse.json(
      { teo },
      {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": "application/json",
        },
      },
    );
  } catch (error) {
    console.error("[Tickers API] request failed:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
