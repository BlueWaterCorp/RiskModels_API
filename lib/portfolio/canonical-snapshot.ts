/**
 * Canonical JSON portfolio snapshot for POST /api/snapshot (type: portfolio).
 * Reuses runPortfolioRiskComputation + V3 Zarr history (fetchBatchHistory); no duplicated risk math.
 */

import { refusalFields, type TickerRefusal } from "@/lib/identity/ticker-policy";
import { resolveBenchmarkId } from "@/lib/dal/funds-zarr-reader";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import {
  fetchBatchHistory,
  fetchLatestMetricsWithFallback,
  resolveSymbolsByTickers,
  type V3MetricKey,
} from "@/lib/dal/risk-engine-v3";
import {
  groupTickersBySymbol,
  mergePositionsBySymbol,
  netPositionsByTicker,
  normalizeWeights,
  type MissingWeightedPosition,
  runPortfolioRiskComputation,
} from "@/lib/portfolio/portfolio-risk-core";
import {
  computeDiversificationMetrics,
  type CorrelationMatrix,
  type DiversificationResult,
  type DiversificationTickerMetrics,
} from "@/lib/portfolio/portfolio-diversification";
import { fetchEtfCorrelationMatrices } from "@/lib/portfolio/portfolio-diversification-etf-returns";
import type { HedgeLevelsBlock } from "@/lib/risk/hedge-levels";

const RETURN_LAYER_KEYS: V3MetricKey[] = [
  "returns_gross",
  "l1_fr",
  "l2_fr",
  "l3_fr",
  "l3_rr",
  "vol_23d",
];

export type SnapshotPortfolioRow = {
  ticker: string;
  weight?: number;
  shares?: number;
};

export type CanonicalSnapshotResponse = {
  partial?: true;
  missing_positions?: MissingWeightedPosition[];
  snapshot: {
    as_of: string;
    lookback_trading_days: number;
    mode: "frozen";
    benchmark: string | null;
    /**
     * Resolved `BenchmarkContext` id (e.g. `BW-BENCH-SPY`) when `benchmark` is
     * a known alias or `BW-BENCH-*` id; `null` if `benchmark` is null or
     * unresolvable. Lets consumers chase the resolved id back to its
     * definition via `/api/data/benchmark/{id}` (L.8-v2 #2).
     */
    benchmark_context_id: string | null;
    /** Populated only when the request was `type: "ticker"`. */
    ticker_meta?: {
      ticker: string;
      symbol: string;
      sector_etf: string | null;
      subsector_etf: string | null;
      asset_type: string | null;
      /** Active L3 factors for this ticker: [SPY, sector_etf, subsector_etf] (deduped). */
      factors: string[];
    };
    positions: Array<{
      ticker: string;
      weight: number;
      symbol: string;
      /** Ticker whose series answers this holding, when it is another share class (BRK-B for BRK-A). */
      modelled_ticker?: string;
      teo: string | null;
      l3_mkt_er: number | null;
      l3_sec_er: number | null;
      l3_sub_er: number | null;
      l3_res_er: number | null;
      l3_mkt_hr: number | null;
      l3_sec_hr: number | null;
      l3_sub_hr: number | null;
      vol_23d: number | null;
      hedge_levels?: HedgeLevelsBlock | null;
    }>;
    /**
     * Shares of the *portfolio's* realized variance, summing to ~1. Computed
     * from the daily layer return strips as cov(strip_k, gross)/var(gross) when
     * there's enough history (`variance_decomposition_basis: "realized_strips"`)
     * — fully empirical, so the residual share already reflects every
     * cross-holding residual covariance (no "residuals are mutually uncorrelated"
     * assumption). Falls back to `"etf_correlation_adjusted"` (the
     * `diversification.correlation_adjusted` shares, renormalized) for short
     * windows, or `"naive_pws"` (per-holding ER weighted sum) as a last resort.
     */
    variance_decomposition: {
      market: number | null;
      sector: number | null;
      subsector: number | null;
      residual: number | null;
      systematic: number | null;
    };
    /** How `variance_decomposition` was derived (see above). */
    variance_decomposition_basis: "realized_strips" | "etf_correlation_adjusted" | "naive_pws";
    /**
     * Naive (position-weighted-sum, "if residuals were perfectly correlated")
     * vs an ETF-correlation-adjusted decomposition + per-layer diversification
     * credit. `correlation_adjusted` is in variance-fraction-of-average-position
     * units (so its `total` is < 1 by the total diversification benefit). It's a
     * useful supplementary view; the headline `variance_decomposition` above is
     * usually the realized-strip decomposition instead (see
     * `variance_decomposition_basis`) and only falls back to a renormalized
     * `correlation_adjusted` for short windows.
     */
    diversification: DiversificationResult;
    portfolio_volatility_23d: number | null;
    data_quality_flags: string[];
    /** Holdings-weighted L1/L2/L3 hedge snapshot (descriptive aggregates). */
    portfolio_hedge_levels?: HedgeLevelsBlock | null;
    unresolved: MissingWeightedPosition[];
  };
  time_behavior: {
    teo: string[];
    cumulative_return: number[];
    drawdown: number[];
  };
  attribution: {
    teo: string[];
    /** Portfolio daily returns (frozen weights). */
    gross: number[];
    market: number[];
    sector: number[];
    subsector: number[];
    residual: number[];
    /** sector/subsector are incremental strips: l2−l1, l3−l2 (when data available). */
    systematic: number[];
  };
  risk_summary: {
    dominant_drivers: string[];
    concentration: {
      high_single_name: boolean;
      high_layer_concentration: boolean;
    };
    top_exposures: Array<{
      ticker: string;
      weight: number;
      l3_mkt_er: number | null;
      l3_sec_er: number | null;
      l3_sub_er: number | null;
    }>;
    systematic_risk_share: number | null;
    /** Present when daily series used a relaxed same-day coverage threshold (sparse factor history). */
    time_series_caveat?: string;
  };
  metadata: {
    data_as_of: string;
    lookback_days: number;
    mode: string;
    benchmark: string | null;
    /** Mirror of `snapshot.benchmark_context_id` (additive — L.8-v2 #2). */
    benchmark_context_id: string | null;
  };
};

/**
 * Normalize whole-book weights, converting shares using the latest price_close.
 */
export async function resolveSnapshotPortfolioToWeights(
  rows: SnapshotPortfolioRow[],
): Promise<{ ok: true; positions: { ticker: string; weight: number }[] } | { ok: false; error: string; status: number; details?: unknown; reason?: string; refusal?: TickerRefusal }> {
  if (rows.length === 0) {
    return { ok: false, error: "No positions", status: 400 };
  }
  const allWeight = rows.every((r) => r.weight != null);
  if (allWeight) {
    const positions = rows.map((r) => ({ ticker: r.ticker, weight: r.weight! }));
    return { ok: true, positions: normalizeWeights(positions) };
  }

  const refusals = new Map<string, TickerRefusal>();
  const symMap = await resolveSymbolsByTickers(rows.map((r) => r.ticker), { refusals });
  const missing = rows.flatMap(({ ticker, shares }) => {
    const row = symMap.get(ticker);
    const refusal = refusals.get(ticker);
    if (refusal || !row || row.resolution_degraded) {
      return [{
        ticker, shares,
        reason: refusal?.code ?? (row?.resolution_degraded ? "resolution_degraded" : "symbol_not_found"),
        ...(refusal ? { refusal } : {}),
      }];
    }
    return [];
  });
  if (missing.length) {
    return {
      ok: false, status: 400, error: `Symbol not found for ticker ${missing[0].ticker}`,
      ...refusalFields(missing[0].refusal), details: missing,
    };
  }

  const notional: { ticker: string; weight: number }[] = [];
  const unpriced: { ticker: string; shares: number | undefined; reason: string; detail?: string }[] = [];
  for (const r of rows) {
    const resolved = symMap.get(r.ticker)!;
    // A projected class (BRK-A answered by BRK-B's series) has no price of
    // its own here: the sibling's close would misvalue the share count.
    if (resolved.is_modelled_class === false) {
      unpriced.push({
        ticker: r.ticker, shares: r.shares, reason: "price_unavailable",
        detail: `${r.ticker} is modelled through ${resolved.modelled_ticker ?? "another share class"}, whose price differs; send the portfolio as weights.`,
      });
      continue;
    }
    const latest = await fetchLatestMetricsWithFallback(resolved.symbol, ["price_close"], "daily");
    const px = latest?.metrics?.price_close;
    if (px == null || !Number.isFinite(px) || px <= 0) {
      unpriced.push({ ticker: r.ticker, shares: r.shares, reason: "price_unavailable" });
    } else {
      notional.push({ ticker: r.ticker, weight: r.shares! * px });
    }
  }
  if (unpriced.length) {
    return {
      ok: false,
      error: `Could not resolve price_close for ${unpriced[0].ticker}${unpriced[0].detail ? `: ${unpriced[0].detail}` : ""}`,
      status: 400, details: unpriced,
    };
  }
  return { ok: true, positions: normalizeWeights(notional) };
}

function yearsForLookback(lookbackDays: number): number {
  return Math.min(15, Math.max(1, Math.ceil(lookbackDays / 200)));
}

function num(x: number | null | undefined): number {
  if (x == null || !Number.isFinite(x)) {
    throw new Error("complete attribution row contains a missing model value");
  }
  return x;
}

/** Minimum daily observations for a stable realized variance decomposition. */
const MIN_REALIZED_VAR_OBS = 60;

/**
 * Realized variance decomposition from the daily layer return strips.
 *
 * `gross = market + sector + subsector + residual` (exactly, by construction of
 * the strips), so each layer's share of portfolio variance is
 *   cov(strip_k, gross) / var(gross)
 * and the four shares sum to exactly 1 before clamping. This is fully empirical
 * — `var(residual_strip)` carries *all* the cross-holding residual covariances
 * (the residual strip is the weighted sum of per-holding residual returns), so
 * there is no "residuals are mutually uncorrelated" assumption anywhere.
 *
 * A layer can have negative covariance with the portfolio (it acts as a hedge);
 * for a clean "shares of 100%" headline we clamp negatives to 0 and renormalize
 * the positives. Returns null when there aren't enough observations or the
 * portfolio variance is degenerate — the caller then falls back.
 */
export function realizedVarianceShares(strips: {
  gross: number[];
  market: number[];
  sector: number[];
  subsector: number[];
  residual: number[];
}): { market: number; sector: number; subsector: number; residual: number } | null {
  const g = strips.gross;
  const n = g.length;
  if (n < MIN_REALIZED_VAR_OBS) return null;
  const mean = (a: number[]): number => a.reduce((s, v) => s + num(v), 0) / a.length;
  const gMean = mean(g);
  let gVar = 0;
  for (const v of g) gVar += (num(v) - gMean) ** 2;
  gVar /= n;
  if (!(gVar > 1e-15)) return null;

  const covWithGross = (a: number[]): number => {
    if (a.length !== n) return 0;
    const aMean = mean(a);
    let c = 0;
    for (let i = 0; i < n; i++) c += (num(a[i]) - aMean) * (num(g[i]) - gMean);
    return c / n;
  };

  const raw = {
    market: covWithGross(strips.market) / gVar,
    sector: covWithGross(strips.sector) / gVar,
    subsector: covWithGross(strips.subsector) / gVar,
    residual: covWithGross(strips.residual) / gVar,
  };
  const clamped = {
    market: Math.max(0, raw.market),
    sector: Math.max(0, raw.sector),
    subsector: Math.max(0, raw.subsector),
    residual: Math.max(0, raw.residual),
  };
  const total = clamped.market + clamped.sector + clamped.subsector + clamped.residual;
  if (!(total > 1e-12)) return null;
  return {
    market: clamped.market / total,
    sector: clamped.sector / total,
    subsector: clamped.subsector / total,
    residual: clamped.residual / total,
  };
}

/**
 * Build cumulative return and drawdown from daily simple returns.
 */
function compoundAndDrawdown(daily: number[]): { cumulative: number[]; drawdown: number[] } {
  const cumulative: number[] = [];
  const drawdown: number[] = [];
  let w = 1;
  let peak = 1;
  for (const r of daily) {
    w *= 1 + r;
    cumulative.push(w - 1);
    if (w > peak) peak = w;
    drawdown.push(peak > 0 ? w / peak - 1 : 0);
  }
  return { cumulative, drawdown };
}

/** All layer inputs present for frozen-weight attribution on this date. */
function layerRowComplete(m: Record<string, number | null> | undefined): boolean {
  return (
    !!m &&
    Number.isFinite(m.returns_gross) &&
    Number.isFinite(m.l1_fr) &&
    Number.isFinite(m.l2_fr) &&
    Number.isFinite(m.l3_fr) &&
    Number.isFinite(m.l3_rr)
  );
}

function aggregatePortfolioDailySeries(
  sortedTeos: string[],
  byDate: Map<string, Map<string, Record<string, number | null>>>,
  resolvedTickers: string[],
  weightMap: Map<string, number>,
  /** Minimum fraction of resolved portfolio weight that must have complete strips (same calendar day). */
  minWeightCoverage: number,
  partial = false,
): {
  teoOut: string[];
  gross: number[];
  market: number[];
  sector: number[];
  subsector: number[];
  residual: number[];
  systematicDaily: number[];
} {
  const teoOut: string[] = [];
  const gross: number[] = [];
  const market: number[] = [];
  const sector: number[] = [];
  const subsector: number[] = [];
  const residual: number[] = [];
  const systematicDaily: number[] = [];

  const portfolioWeight = (ticker: string): number => {
    const weight = weightMap.get(ticker);
    if (weight == null || !Number.isFinite(weight)) {
      throw new Error(`missing portfolio weight for ${ticker}`);
    }
    return weight;
  };

  const totalW = resolvedTickers.reduce((sum, ticker) => sum + portfolioWeight(ticker), 0);

  for (const teo of sortedTeos) {
    const dateMap = byDate.get(teo)!;
    let wCov = 0;
    const complete: string[] = [];
    for (const t of resolvedTickers) {
      const m = dateMap.get(t);
      if (!layerRowComplete(m)) continue;
      wCov += portfolioWeight(t);
      complete.push(t);
    }
    const coverRatio = totalW > 0 ? wCov / totalW : 0;
    if (coverRatio + 1e-9 < minWeightCoverage) continue;

    const rn = partial ? 1 : wCov > 0 ? 1 / wCov : 0;
    let gSum = 0;
    let mSum = 0;
    let sSum = 0;
    let uSum = 0;
    let rSum = 0;
    for (const tk of complete) {
      const w = portfolioWeight(tk) * rn;
      const m = dateMap.get(tk)!;
      const g = m.returns_gross!;
      const l1 = m.l1_fr!;
      const l2 = m.l2_fr!;
      const l3 = m.l3_fr!;
      const rr = m.l3_rr!;
      gSum += w * num(g);
      // l1_fr / l2_fr / l3_fr are the per-level *incremental* orthogonalized
      // factor legs (zarr `factor_return`, not `combined_factor_return`), so
      // gross = l1_fr + l2_fr + l3_fr + l3_rr exactly. Differencing them
      // (l2 - l1, l3 - l2) treats them as cumulative and breaks that identity.
      mSum += w * num(l1);
      sSum += w * num(l2);
      uSum += w * num(l3);
      rSum += w * num(rr);
    }
    teoOut.push(teo);
    gross.push(gSum);
    market.push(mSum);
    sector.push(sSum);
    subsector.push(uSum);
    residual.push(rSum);
    systematicDaily.push(mSum + sSum + uSum);
  }

  return { teoOut, gross, market, sector, subsector, residual, systematicDaily };
}

/**
 * The strictest coverage tier that still fills the lookback. A looser tier's
 * days include every stricter tier's days, so the loosest tier says how many of
 * the last `lookbackDays` dates can be served at all. A stricter tier is used
 * when it has at least half of those; otherwise one old fully covered day would
 * stand in for twenty recent ones.
 */
function resolveDailySeriesWithCoverageFallback(
  sortedTeos: string[],
  byDate: Map<string, Map<string, Record<string, number | null>>>,
  resolvedTickers: string[],
  weightMap: Map<string, number>,
  partial: boolean,
  lookbackDays: number,
): ReturnType<typeof aggregatePortfolioDailySeries> & { coverageTierUsed: number } {
  const seriesAt = (tier: number) => ({
    ...aggregatePortfolioDailySeries(sortedTeos, byDate, resolvedTickers, weightMap, tier, partial),
    coverageTierUsed: tier,
  });
  const windowStart = sortedTeos[Math.max(0, sortedTeos.length - lookbackDays)];
  const daysInLookback = (s: { teoOut: string[] }) =>
    windowStart === undefined ? 0 : s.teoOut.filter((teo) => teo >= windowStart).length;

  const loosest = seriesAt(0.8);
  const available = daysInLookback(loosest);
  for (const tier of [1 - 1e-9, 0.94]) {
    const s = seriesAt(tier);
    if (s.teoOut.length > 0 && daysInLookback(s) * 2 >= available) return s;
  }
  return loosest;
}

export async function buildCanonicalPortfolioSnapshot(input: {
  positions: { ticker: string; weight: number }[];
  lookbackDays: number;
  mode: "frozen";
  benchmark: string | null;
}): Promise<
  { ok: true; body: CanonicalSnapshotResponse } | { ok: false; error: string; status: number; details?: unknown; reason?: string; refusal?: TickerRefusal }
> {
  const { positions: submitted, lookbackDays, mode, benchmark } = input;
  // L.8-v2 #2: resolve once via the catalog mirror; null when benchmark is null
  // or the alias / id is unknown. Raw string still echoes back unchanged.
  const benchmark_context_id = benchmark ? resolveBenchmarkId(benchmark) : null;
  const years = yearsForLookback(lookbackDays);

  const core = await runPortfolioRiskComputation(submitted, {
    // timeSeries=false: this builder consumes perTicker / portfolioER /
    // portfolioVol / hedge levels / errorsList but never core.timeSeriesData,
    // so the full L3_ER_KEYS history slice it triggers (symbols × 6 keys of
    // serialized GCS chunk reads) was dead work on every /api/snapshot call.
    timeSeries: false,
    years,
    includeHedgeRatios: true,
    // Positions here carry no price.
    rawPriceServed: false,
  });

  if (core.status === "invalid") {
    return {
      ok: false,
      error: "No valid positions",
      status: 400,
      details: core.errors,
    };
  }
  if (core.status === "syncing") {
    return { ok: false, error: "No positions to process", status: 400 };
  }
  if (core.status !== "ok") {
    return { ok: false, error: "Unexpected portfolio state", status: 500 };
  }

  const partial = core.errorsList.length > 0;
  // Keep the original frozen weights for complete snapshots. For partial
  // snapshots, use the core's netted weights and whole-book coverage.
  // Repeated lots of one ticker are one holding: net them like the core does.
  const nettedSubmitted = netPositionsByTicker(submitted);
  const weightMap = partial ? core.weights : new Map(nettedSubmitted.map((p) => [p.ticker, p.weight]));
  const resolvedTickers = partial ? Object.keys(core.perTicker) : nettedSubmitted.map((p) => p.ticker);
  const symbolFor = (ticker: string) => String(core.perTicker[ticker].symbol);

  const startDate = new Date();
  startDate.setUTCFullYear(startDate.getUTCFullYear() - years);
  const startStr = startDate.toISOString().slice(0, 10);
  const symbols = [...new Set(resolvedTickers.map(symbolFor))];

  const rows = await fetchBatchHistory(symbols, RETURN_LAYER_KEYS, {
    periodicity: "daily",
    startDate: startStr,
    orderBy: "asc",
  });

  // GOOG and GOOGL share one model symbol: give each row to both holdings.
  const tickersBySymbol = groupTickersBySymbol(resolvedTickers, symbolFor);
  const byDate = new Map<string, Map<string, Record<string, number | null>>>();
  for (const row of rows) {
    const tickers = tickersBySymbol.get(row.symbol);
    if (!tickers) continue;
    if (!byDate.has(row.teo)) byDate.set(row.teo, new Map());
    const dm = byDate.get(row.teo)!;
    for (const t of tickers) {
      if (!dm.has(t)) dm.set(t, {});
      dm.get(t)![row.metric_key] = row.metric_value;
    }
  }

  const sortedTeos = Array.from(byDate.keys()).sort();

  const daily = resolveDailySeriesWithCoverageFallback(
    sortedTeos,
    byDate,
    resolvedTickers,
    weightMap,
    partial,
    lookbackDays,
  );
  const { teoOut, gross, market, sector, subsector, residual, systematicDaily, coverageTierUsed } =
    daily;

  const sliceStart = Math.max(0, teoOut.length - lookbackDays);
  const teoS = teoOut.slice(sliceStart);
  const gS = gross.slice(sliceStart);
  const mS = market.slice(sliceStart);
  const sS = sector.slice(sliceStart);
  const uS = subsector.slice(sliceStart);
  const rS = residual.slice(sliceStart);
  const sysS = systematicDaily.slice(sliceStart);

  let timeSeriesCaveat: string | undefined;
  if (teoS.length > 0 && coverageTierUsed < 1 - 1e-9) {
    timeSeriesCaveat = `Daily return / attribution lines include only dates where at least ${(coverageTierUsed * 100).toFixed(0)}% of ${partial ? "the modelled holdings' weight" : "portfolio weight"} had full gross + factor strips; holdings missing that day were dropped and the rest ${partial ? "kept their shares of the whole submitted book" : "were reweighted to sum to one for that day's portfolio return (frozen weights elsewhere)"}.`;
  }

  const { cumulative, drawdown } = compoundAndDrawdown(gS);

  const firstTicker = resolvedTickers[0]!;
  const asOf = String(
    (core.perTicker[firstTicker] as { teo?: string })?.teo ?? "",
  );
  const meta = await getRiskMetadata();

  const perPositions: CanonicalSnapshotResponse["snapshot"]["positions"] = [];
  for (const t of resolvedTickers) {
    const pt = core.perTicker[t] as Record<string, unknown>;
    const weight = pt.weight;
    if (typeof weight !== "number" || !Number.isFinite(weight)) {
      throw new Error(`missing portfolio weight for ${t}`);
    }
    perPositions.push({
      ticker: t,
      weight,
      symbol: String(pt.symbol ?? ""),
      ...(typeof pt.modelled_ticker === "string" ? { modelled_ticker: pt.modelled_ticker } : {}),
      teo: (pt.teo as string) ?? null,
      l3_mkt_er: (pt.l3_mkt_er as number) ?? null,
      l3_sec_er: (pt.l3_sec_er as number) ?? null,
      l3_sub_er: (pt.l3_sub_er as number) ?? null,
      l3_res_er: (pt.l3_res_er as number) ?? null,
      l3_mkt_hr: (pt.l3_mkt_hr as number) ?? null,
      l3_sec_hr: (pt.l3_sec_hr as number) ?? null,
      l3_sub_hr: (pt.l3_sub_hr as number) ?? null,
      vol_23d: (pt.vol_23d as number) ?? null,
      hedge_levels:
        pt.hedge_levels != null ? (pt.hedge_levels as HedgeLevelsBlock) : undefined,
    });
  }
  perPositions.sort((a, b) => b.weight - a.weight);

  // Share classes on one model series (GOOG + GOOGL) are one name here, and a
  // missing holding's weight still counts (weightMap keeps it in partial books).
  const maxW = mergePositionsBySymbol(
    Array.from(weightMap, ([ticker, weight]) => ({ ticker, weight })),
    (t) => (core.perTicker[t]?.symbol as string | undefined) ?? null,
  ).reduce<number | undefined>((m, p) => (m == null || p.weight > m ? p.weight : m), undefined);
  const highSingle = maxW != null && maxW > 0.4 + 1e-9;

  // ── Diversification-adjusted decomposition ───────────────────────────────
  // `core.portfolioER` is the naive position-weighted sum (treats the book as
  // one weighted-average position — wrong for residual, which is ~uncorrelated
  // across names, and overstated for sector/subsector). Compute the
  // correlation-adjusted decomposition and make *that* the headline. The naive
  // figures + the credit stay available in `snapshot.diversification`.
  const tickerMetrics = new Map<string, DiversificationTickerMetrics>();
  const sectorEtfSet = new Set<string>();
  const subsectorEtfSet = new Set<string>();
  for (const t of resolvedTickers) {
    const pt = core.perTicker[t] as Record<string, unknown>;
    const sectorEtf =
      (pt.sector_etf as string | undefined) ?? null;
    const subsectorEtf =
      (pt.subsector_etf as string | undefined) ?? null;
    tickerMetrics.set(t, {
      l3_mkt_er: (pt.l3_mkt_er as number) ?? null,
      l3_sec_er: (pt.l3_sec_er as number) ?? null,
      l3_sub_er: (pt.l3_sub_er as number) ?? null,
      l3_res_er: (pt.l3_res_er as number) ?? null,
      sector_etf: sectorEtf,
      subsector_etf: subsectorEtf,
    });
    if (sectorEtf) sectorEtfSet.add(sectorEtf);
    if (subsectorEtf) subsectorEtfSet.add(subsectorEtf);
  }

  let etfCorrelations: { sector: CorrelationMatrix; subsector: CorrelationMatrix } = {
    sector: { etfs: [], R: [] },
    subsector: { etfs: [], R: [] },
  };
  try {
    etfCorrelations = await fetchEtfCorrelationMatrices(
      [...sectorEtfSet],
      [...subsectorEtfSet],
      lookbackDays,
    );
  } catch {
    // Non-fatal: residual still gets its concentration multiplier (needs no
    // correlations); sector/subsector simply receive no diversification credit.
  }

  const diversification = computeDiversificationMetrics({
    // GOOG + GOOGL on one series are one residual exposure, not two.
    positions: mergePositionsBySymbol(
      Array.from(weightMap, ([ticker, weight]) => ({ ticker, weight })),
      (t) => (core.perTicker[t]?.symbol as string | undefined) ?? null,
    ),
    tickerMetrics,
    etfCorrelations,
    windowDays: lookbackDays,
  });

  // Headline decomposition, in order of preference:
  //  1. realized_strips      — cov(strip_k, gross)/var(gross) from the daily
  //                            layer return strips (fully empirical; the residual
  //                            strip carries all cross-holding residual
  //                            covariances — no "uncorrelated residuals" assumption).
  //  2. etf_correlation_adjusted — `correlation_adjusted` from computeDiversificationMetrics
  //                            (sector/subsector get a realized-ETF-correlation
  //                            multiplier; residual gets a concentration multiplier),
  //                            renormalized to sum to 1. Used when the strip series
  //                            is too short / degenerate.
  //  3. naive_pws            — last-resort weighted sum of per-holding ER.
  const adj = diversification.correlation_adjusted;
  const stripDecomp = realizedVarianceShares({
    gross: gS,
    market: mS,
    sector: sS,
    subsector: uS,
    residual: rS,
  });
  let varianceDecompBasis: "realized_strips" | "etf_correlation_adjusted" | "naive_pws";
  let decomp: { market: number | null; sector: number | null; subsector: number | null; residual: number | null };
  if (stripDecomp) {
    decomp = stripDecomp;
    varianceDecompBasis = "realized_strips";
  } else if (
    adj.total != null &&
    adj.total > 1e-9 &&
    adj.market_er != null &&
    adj.sector_er != null &&
    adj.subsector_er != null &&
    adj.residual_er != null
  ) {
    decomp = {
      market: adj.market_er / adj.total,
      sector: adj.sector_er / adj.total,
      subsector: adj.subsector_er / adj.total,
      residual: adj.residual_er / adj.total,
    };
    varianceDecompBasis = "etf_correlation_adjusted";
  } else {
    decomp = {
      market: core.portfolioER.market,
      sector: core.portfolioER.sector,
      subsector: core.portfolioER.subsector,
      residual: core.portfolioER.residual,
    };
    varianceDecompBasis = "naive_pws";
  }
  const decompSystematic =
    decomp.market != null && decomp.sector != null && decomp.subsector != null
      ? decomp.market + decomp.sector + decomp.subsector
      : null;
  const highLayer =
    decomp.market != null && decomp.sector != null && decomp.subsector != null
      ? Math.max(decomp.market, decomp.sector, decomp.subsector) > 0.55
      : false;

  const driverScores = ([
    { label: "market", value: decomp.market },
    { label: "sector", value: decomp.sector },
    { label: "subsector", value: decomp.subsector },
    { label: "residual", value: decomp.residual },
  ] as Array<{ label: string; value: number | null }>)
    .filter((driver): driver is { label: string; value: number } => driver.value != null)
    .sort((a, b) => b.value - a.value);
  const dominant_drivers = driverScores.slice(0, 3).map((d) => d.label);

  const top_exposures = perPositions.slice(0, 10).map((p) => ({
    ticker: p.ticker,
    weight: p.weight,
    l3_mkt_er: p.l3_mkt_er,
    l3_sec_er: p.l3_sec_er,
    l3_sub_er: p.l3_sub_er,
  }));

  // Shares sum to ~1, so systematic_risk_share == decompSystematic.
  const systematic_risk_share = decompSystematic;

  const body: CanonicalSnapshotResponse = {
    ...(partial ? { partial: true, missing_positions: core.errorsList } : {}),
    snapshot: {
      as_of: asOf || meta.data_as_of,
      lookback_trading_days: teoS.length,
      mode,
      benchmark: benchmark,
      benchmark_context_id,
      positions: perPositions,
      variance_decomposition: {
        market: decomp.market,
        sector: decomp.sector,
        subsector: decomp.subsector,
        residual: decomp.residual,
        systematic: decompSystematic,
      },
      variance_decomposition_basis: varianceDecompBasis,
      diversification,
      portfolio_volatility_23d: core.portfolioVol,
      data_quality_flags: core.data_quality_flags,
      ...(core.portfolio_hedge_levels
        ? { portfolio_hedge_levels: core.portfolio_hedge_levels }
        : {}),
      unresolved: core.errorsList,
    },
    time_behavior: {
      teo: teoS,
      cumulative_return: cumulative,
      drawdown,
    },
    attribution: {
      teo: teoS,
      gross: gS,
      market: mS,
      sector: sS,
      subsector: uS,
      residual: rS,
      systematic: sysS,
    },
    risk_summary: {
      dominant_drivers,
      concentration: {
        high_single_name: highSingle,
        high_layer_concentration: highLayer,
      },
      top_exposures,
      systematic_risk_share,
      ...(timeSeriesCaveat ? { time_series_caveat: timeSeriesCaveat } : {}),
    },
    metadata: {
      data_as_of: meta.data_as_of,
      lookback_days: lookbackDays,
      mode,
      benchmark: benchmark,
      benchmark_context_id,
    },
  };

  return { ok: true, body };
}

/**
 * Snapshot Architecture v3 — `type: "ticker"` shim.
 *
 * Delegates to `buildCanonicalPortfolioSnapshot` with a single-position
 * portfolio at weight 1.0, so the response shape (snapshot / time_behavior /
 * attribution / risk_summary) stays identical across both branches per the v3
 * spec. Augments `snapshot.ticker_meta` with sector/subsector/asset_type and
 * the active L3 factor list for the ticker.
 *
 * Null-guard: if `subsector_etf` is missing in the registry (per F.9 — 40 XLY
 * tickers don't have a subsector mapping yet), it falls back to `sector_etf`
 * for the factor list. The downstream computation already handles null
 * subsectors via `subsector_etf || sector_etf` semantics in the DAL.
 */
export async function buildCanonicalTickerSnapshot(input: {
  ticker: string;
  lookbackDays: number;
  mode: "frozen";
  benchmark: string | null;
}): Promise<
  { ok: true; body: CanonicalSnapshotResponse } | { ok: false; error: string; status: number; details?: unknown; reason?: string; refusal?: TickerRefusal }
> {
  const { ticker, lookbackDays, mode, benchmark } = input;

  const refusals = new Map<string, TickerRefusal>();
  const symMap = await resolveSymbolsByTickers([ticker], { refusals });
  const symRec = symMap.get(ticker);
  if (!symRec || symRec.resolution_degraded) {
    return {
      ok: false, error: `Symbol not found for ticker ${ticker}`, status: 404,
      ...(symRec?.resolution_degraded ? { reason: "resolution_degraded" } : refusalFields(refusals.get(ticker))),
    };
  }

  const portfolioResult = await buildCanonicalPortfolioSnapshot({
    positions: [{ ticker, weight: 1.0 }],
    lookbackDays,
    mode,
    benchmark,
  });
  if (!portfolioResult.ok) return portfolioResult;

  const sectorEtf = symRec.sector_etf || null;
  const subsectorEtf = symRec.subsector_etf || symRec.sector_etf || null;
  const factors = ["SPY"];
  if (sectorEtf && !factors.includes(sectorEtf)) factors.push(sectorEtf);
  if (subsectorEtf && !factors.includes(subsectorEtf)) factors.push(subsectorEtf);

  portfolioResult.body.snapshot.ticker_meta = {
    ticker: symRec.ticker,
    symbol: symRec.symbol,
    sector_etf: sectorEtf,
    subsector_etf: subsectorEtf,
    asset_type: symRec.asset_type || null,
    factors,
  };

  return { ok: true, body: portfolioResult.body };
}
