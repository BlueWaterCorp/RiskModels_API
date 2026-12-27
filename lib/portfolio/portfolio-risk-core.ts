/**
 * Shared portfolio L3 variance decomposition (used by /portfolio/risk-index and /portfolio/risk-snapshot).
 * Calls DAL directly — no internal HTTP — so callers are not double-billed.
 */

import { normalizeTickerNotation } from "@/lib/ticker-aliases";
import { type TickerRefusal } from "@/lib/identity/ticker-policy";
import { isRestrictedSourceSymbol } from "@/lib/data-license";
import {
  fetchLatestMetricsWithFallback,
  fetchBatchHistory,
  resolveSymbolsByTickers,
  type V3MetricKey,
} from "@/lib/dal/risk-engine-v3";
import { DEFAULT_USER_SEGMENT } from "@/lib/dal/hedge-recommendation";
import { computeHedgeRecommendationSnapshot } from "@/lib/risk/hedge-recommendation-service";
import {
  aggregatePortfolioHedgeLevels,
  buildHedgeLevels,
  type HedgeLevelsBlock,
} from "@/lib/risk/hedge-levels";

export const L3_ER_KEYS: V3MetricKey[] = [
  "l3_mkt_er",
  "l3_sec_er",
  "l3_sub_er",
  "l3_res_er",
];

/** Full L1/L2/L3 hedge scalars + L3 ER for portfolio snapshots / hedge_levels. */
const PORTFOLIO_HEDGE_LEVEL_KEYS: V3MetricKey[] = [
  "l1_mkt_hr",
  "l1_mkt_er",
  "l1_res_er",
  "l2_mkt_hr",
  "l2_sec_hr",
  "l2_mkt_er",
  "l2_sec_er",
  "l2_res_er",
  "l3_mkt_hr",
  "l3_sec_hr",
  "l3_sub_hr",
  "l3_mkt_er",
  "l3_sec_er",
  "l3_sub_er",
  "l3_res_er",
];

/** Lstar pair carried through every portfolio compute so the per-row payload
 *  and the parallel `lstar_attribution` block both have what they need. The
 *  per-row `lstar_rr` is the dispatched residual *return* (a scalar from
 *  MetricsV3); the portfolio-level Lstar attribution dispatches L1/L2/L3 ERs
 *  per name based on each name's `lstar_level`. */
const LSTAR_KEYS: V3MetricKey[] = ["lstar_rr", "lstar_level"];

const EXTRA_METRIC_KEYS: V3MetricKey[] = ["vol_23d", "price_close", ...LSTAR_KEYS];

function metricKeys(includeHedgeRatios: boolean): V3MetricKey[] {
  if (includeHedgeRatios) {
    return [...PORTFOLIO_HEDGE_LEVEL_KEYS, ...EXTRA_METRIC_KEYS];
  }
  return [...L3_ER_KEYS, ...EXTRA_METRIC_KEYS];
}

/** Per-name dispatch table: for one name's `lstar_level`, return that
 *  cascade depth's market/sector/subsector/residual ER (sourced from
 *  L1_ / L2_ / L3_ keys in MetricsV3). null lstar → null (caller drops the
 *  name from the Lstar aggregate; coverage block surfaces the drop). */
function dispatchedERForLstar(
  er: Record<string, number | null>,
  lstarLevel: number | null,
): {
  market: number;
  sector: number;
  subsector: number;
  residual: number;
} | null {
  const finite = (value: number | null | undefined): value is number =>
    value != null && Number.isFinite(value);
  if (lstarLevel == null) return null;
  const lvl = Math.round(lstarLevel);
  if (lvl === 1) {
    if (!finite(er.l1_mkt_er) || !finite(er.l1_res_er)) return null;
    return {
      market: er.l1_mkt_er,
      sector: 0,
      subsector: 0,
      residual: er.l1_res_er,
    };
  }
  if (lvl === 2) {
    if (!finite(er.l2_mkt_er) || !finite(er.l2_sec_er) || !finite(er.l2_res_er)) return null;
    return {
      market: er.l2_mkt_er,
      sector: er.l2_sec_er,
      subsector: 0,
      residual: er.l2_res_er,
    };
  }
  if (lvl === 3) {
    if (
      !finite(er.l3_mkt_er) ||
      !finite(er.l3_sec_er) ||
      !finite(er.l3_sub_er) ||
      !finite(er.l3_res_er)
    ) return null;
    return {
      market: er.l3_mkt_er,
      sector: er.l3_sec_er,
      subsector: er.l3_sub_er,
      residual: er.l3_res_er,
    };
  }
  return null;
}

export interface PortfolioLstarAttribution {
  market: number | null;
  sector: number | null;
  subsector: number | null;
  residual: number | null;
  /** Ratio of covered absolute position weight to total absolute position weight
   *  for names that contributed (valid level plus its complete ER vector). */
  weight_covered: number;
  /** Count of names dropped due to a missing level or incomplete ER vector. */
  dropped_count: number;
  aggregation: "covered_weights_not_renormalized";
  data_quality_flags: string[];
}

export function computePortfolioLstarAttribution(
  tickerMetrics: Map<string, Record<string, number | null>>,
  weights: Map<string, number>,
): PortfolioLstarAttribution {
  let market = 0;
  let sector = 0;
  let subsector = 0;
  let residual = 0;
  let droppedCount = 0;
  let coveredCount = 0;
  let coveredAbsWeight = 0;
  const totalAbsWeight = [...weights.values()].reduce((sum, weight) => sum + Math.abs(weight), 0);

  for (const [ticker, w] of weights) {
    const er = tickerMetrics.get(ticker);
    if (!er) {
      droppedCount += 1;
      continue;
    }
    const dispatched = dispatchedERForLstar(
      er,
      (er.lstar_level as number | null) ?? null,
    );
    if (!dispatched) {
      droppedCount += 1;
      continue;
    }
    market += w * dispatched.market;
    sector += w * dispatched.sector;
    subsector += w * dispatched.subsector;
    residual += w * dispatched.residual;
    coveredAbsWeight += Math.abs(w);
    coveredCount += 1;
  }

  const hasCoverage = coveredCount > 0;
  const coverage = totalAbsWeight > 0 ? coveredAbsWeight / totalAbsWeight : 0;
  return {
    market: hasCoverage ? market : null,
    sector: hasCoverage ? sector : null,
    subsector: hasCoverage ? subsector : null,
    residual: hasCoverage ? residual : null,
    weight_covered: coverage,
    dropped_count: droppedCount,
    aggregation: "covered_weights_not_renormalized",
    data_quality_flags: coverage < 1 ? ["lstar_er_coverage_incomplete"] : [],
  };
}

/** Sum weights of positions naming the same ticker (trimmed, upper-cased), keeping first-seen order. */
/**
 * Tickers grouped by model symbol. Share classes the model projects onto one
 * series (GOOG and GOOGL) share a symbol, so a history row belongs to each.
 */
export function groupTickersBySymbol(
  tickers: readonly string[],
  symbolFor: (ticker: string) => string | null | undefined,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of tickers) {
    const sym = symbolFor(t);
    if (!sym) continue;
    const list = out.get(sym);
    if (list) list.push(t);
    else out.set(sym, [t]);
  }
  return out;
}

/**
 * Positions with every ticker on one model symbol merged into the first, so
 * math that squares or pairs weights treats GOOG + GOOGL as one holding of
 * that series. Tickers without a symbol (dropped positions) pass through.
 */
export function mergePositionsBySymbol(
  positions: readonly { ticker: string; weight: number }[],
  symbolFor: (ticker: string) => string | null | undefined,
): { ticker: string; weight: number }[] {
  const out: { ticker: string; weight: number }[] = [];
  const bySymbol = new Map<string, { ticker: string; weight: number }>();
  for (const p of positions) {
    const sym = symbolFor(p.ticker);
    const held = sym ? bySymbol.get(sym) : undefined;
    if (held) {
      held.weight += p.weight;
      continue;
    }
    const row = { ticker: p.ticker, weight: p.weight };
    if (sym) bySymbol.set(sym, row);
    out.push(row);
  }
  return out;
}

export function netPositionsByTicker(
  positions: { ticker: string; weight: number }[],
): { ticker: string; weight: number }[] {
  const out = new Map<string, number>();
  for (const p of positions) {
    const t = p.ticker.trim().toUpperCase();
    out.set(t, (out.get(t) ?? 0) + p.weight); // allow-default: accumulator - first position for a ticker starts at zero
  }
  return [...out].map(([ticker, weight]) => ({ ticker, weight }));
}

export function normalizeWeights<T extends { weight: number }>(
  positions: T[],
  totalWeight = positions.reduce((acc, p) => acc + p.weight, 0),
): T[] {
  if (totalWeight === 0) return positions;
  return positions.map((p) => ({ ...p, weight: p.weight / totalWeight }));
}

export function computePortfolioER(
  tickerERs: Map<string, Record<string, number | null>>,
  weights: Map<string, number>,
): {
  market: number | null;
  sector: number | null;
  subsector: number | null;
  residual: number | null;
  er_coverage: number;
  names_covered: number;
  names_total: number;
  aggregation: "covered_weights_not_renormalized";
  data_quality_flags: string[];
} {
  let market = 0;
  let sector = 0;
  let subsector = 0;
  let residual = 0;
  let coveredAbsWeight = 0;
  let namesCovered = 0;
  const totalAbsWeight = [...weights.values()].reduce((sum, weight) => sum + Math.abs(weight), 0);

  for (const [ticker, w] of weights) {
    const er = tickerERs.get(ticker);
    if (
      !er ||
      er.l3_mkt_er == null || !Number.isFinite(er.l3_mkt_er) ||
      er.l3_sec_er == null || !Number.isFinite(er.l3_sec_er) ||
      er.l3_sub_er == null || !Number.isFinite(er.l3_sub_er) ||
      er.l3_res_er == null || !Number.isFinite(er.l3_res_er)
    ) continue;
    market += w * er.l3_mkt_er;
    sector += w * er.l3_sec_er;
    subsector += w * er.l3_sub_er;
    residual += w * er.l3_res_er;
    coveredAbsWeight += Math.abs(w);
    namesCovered += 1;
  }

  const coverage = totalAbsWeight > 0 ? coveredAbsWeight / totalAbsWeight : 0;
  const hasCoverage = namesCovered > 0;
  return {
    market: hasCoverage ? market : null,
    sector: hasCoverage ? sector : null,
    subsector: hasCoverage ? subsector : null,
    residual: hasCoverage ? residual : null,
    er_coverage: coverage,
    names_covered: namesCovered,
    names_total: weights.size,
    aggregation: "covered_weights_not_renormalized",
    data_quality_flags: coverage < 1 ? ["portfolio_er_coverage_incomplete"] : [],
  };
}

export function computePortfolioVolatility(
  tickerMetrics: Map<string, Record<string, number | null>>,
  weights: Map<string, number>,
): {
  value: number | null;
  coverage: number;
  aggregation: "covered_weights_not_renormalized";
  data_quality_flags: string[];
} {
  let totalVol = 0;
  let hasAny = false;
  let coveredAbsWeight = 0;
  const totalAbsWeight = [...weights.values()].reduce((sum, weight) => sum + Math.abs(weight), 0);

  for (const [ticker, w] of weights) {
    const m = tickerMetrics.get(ticker);
    const vol = m?.vol_23d;
    if (vol != null && Number.isFinite(vol)) {
      totalVol += w * vol;
      hasAny = true;
      coveredAbsWeight += Math.abs(w);
    }
  }

  const coverage = totalAbsWeight > 0 ? coveredAbsWeight / totalAbsWeight : 0;
  return {
    value: hasAny ? totalVol : null,
    coverage,
    aggregation: "covered_weights_not_renormalized",
    data_quality_flags: coverage < 1 ? ["portfolio_volatility_coverage_incomplete"] : [],
  };
}

export const PARTIAL_PORTFOLIO_FLAG = "portfolio_volatility_unavailable_unmodelled_positions";

export type MissingWeightedPosition = {
  ticker: string;
  weight: number;
  error: string;
  reason: string;
  refusal?: TickerRefusal;
};

export type PortfolioRiskComputationOk = {
  status: "ok";
  fetchLatencyMs: number;
  portfolioER: ReturnType<typeof computePortfolioER>;
  systematic: number | null;
  portfolioVol: number | null;
  erCoverage: number;
  volCoverage: number;
  aggregation: "covered_weights_not_renormalized";
  data_quality_flags: string[];
  /** Holdings-weighted mean HR/ER per L1/L2/L3 when `includeHedgeRatios` was true. */
  portfolio_hedge_levels?: HedgeLevelsBlock;
  /** Parallel Lstar-dispatched attribution — for each name, picks the ER at
   *  the cascade depth `lstar_level` chose, then weights across the book.
   *  Populated only when `includeHedgeRatios` was true (otherwise L1/L2 ERs
   *  weren't fetched). Names with null `lstar_level` are dropped; see
   *  `weight_covered` and `dropped_count` for coverage. The existing
   *  fixed-L3 `portfolioER` is unchanged — the Lstar attribution runs
   *  alongside, not as a replacement. */
  lstar_attribution?: PortfolioLstarAttribution;
  weights: Map<string, number>;
  perTicker: Record<string, Record<string, unknown> & { weight: number }>;
  summary: {
    total_positions: number;
    resolved: number;
    errors: number;
  };
  errorsList: MissingWeightedPosition[];
  timeSeriesData?: Array<{
    date: string;
    market_er: number | null;
    sector_er: number | null;
    subsector_er: number | null;
    residual_er: number | null;
    systematic_er: number | null;
    er_coverage: number;
    data_quality_flags: string[];
  }>;
};

export type PortfolioRiskComputationResult =
  | { status: "syncing" }
  | {
      status: "invalid";
      errors: MissingWeightedPosition[];
    }
  | PortfolioRiskComputationOk;

/**
 * Core PRI-style computation for one or more weighted positions.
 */
export async function runPortfolioRiskComputation(
  positions: { ticker: string; weight: number }[],
  options: {
    timeSeries: boolean;
    years: number;
    includeHedgeRatios: boolean;
    droppedPositions?: MissingWeightedPosition[];
    /**
     * Whether this caller may receive each holding's `price_close`
     * (`rawFieldsServedTo(context.rawFieldsPermitted)`). Required, so every
     * caller decides. A close is served only for a single-stock request: when the
     * book names more than one stock, resolved or not, no row carries one. Per-holding
     * rules still apply: a class modelled through a sibling and a derived-only source
     * symbol never carry a close.
     */
    rawPriceServed: boolean;
  },
): Promise<PortfolioRiskComputationResult> {
  const fetchStart = performance.now();

  // Net weights per ticker first: two submitted positions can name one ticker, most often after a dated book
  // is carried through reviewed events (FB and META recorded on 2021-12-31 both price as META). A Map keyed
  // by ticker would otherwise keep only the last weight. The exposure route nets the same way.
  const netted = netPositionsByTicker(positions);
  const droppedPositions = options.droppedPositions ?? [];
  const totalWeight = [...netted, ...droppedPositions].reduce((sum, p) => sum + p.weight, 0);
  const normalized = normalizeWeights(netted, totalWeight);
  const errors = normalizeWeights(droppedPositions, totalWeight);
  if (positions.length === 0) {
    return errors.length ? { status: "invalid", errors } : { status: "syncing" };
  }

  const weightMap = new Map(normalized.map((p) => [p.ticker, p.weight]));
  const tickers = normalized.map((p) => p.ticker);
  for (const position of netPositionsByTicker(errors)) {
    // A dated drop can share its submitted label with a surviving renamed security.
    let { ticker } = position;
    while (weightMap.has(ticker)) ticker = `:${ticker}`;
    weightMap.set(ticker, position.weight);
  }
  const refusals = new Map<string, TickerRefusal>();
  const symbolMap = await resolveSymbolsByTickers(tickers, { refusals });
  const drop = (ticker: string, reason: string, error: string, refusal?: TickerRefusal) => {
    errors.push({ ticker, weight: weightMap.get(ticker)!, error, reason, ...(refusal ? { refusal } : {}) });
  };
  let resolvedTickers = tickers.filter((ticker) => {
    const refusal = refusals.get(ticker);
    const row = symbolMap.get(ticker);
    if (refusal) drop(ticker, refusal.code, refusal.message, refusal);
    else if (!row) drop(ticker, "symbol_not_found", `Symbol not found for ticker ${ticker}`);
    else if (row.resolution_degraded) drop(ticker, "resolution_degraded", `Identity could not be verified for ${ticker}`);
    else return true;
    return false;
  });

  if (resolvedTickers.length === 0) return { status: "invalid", errors };

  const keys = metricKeys(options.includeHedgeRatios);
  const tickerMetrics = new Map<string, Record<string, number | null>>();
  const tickerTeos = new Map<string, string>();

  // One read per model symbol: GOOG and GOOGL must see the same row.
  const latestBySymbol = new Map<string, ReturnType<typeof fetchLatestMetricsWithFallback>>();
  await Promise.all(
    resolvedTickers.map(async (ticker) => {
      const sym = symbolMap.get(ticker)!;
      let pending = latestBySymbol.get(sym.symbol);
      if (!pending) {
        pending = fetchLatestMetricsWithFallback(sym.symbol, keys, "daily");
        latestBySymbol.set(sym.symbol, pending);
      }
      const result = await pending;
      if (result && keys.some((key) => key !== "price_close" && Number.isFinite(result.metrics[key]))) {
        tickerMetrics.set(ticker, result.metrics);
        tickerTeos.set(ticker, result.teo);
      }
    }),
  );

  resolvedTickers = resolvedTickers.filter((ticker) => {
    if (tickerMetrics.has(ticker)) return true;
    drop(ticker, "no_risk_metrics", `No risk metrics for ticker ${ticker}`);
    return false;
  });
  if (resolvedTickers.length === 0) return { status: "invalid", errors };

  const portfolioER = computePortfolioER(tickerMetrics, weightMap);
  const systematic =
    portfolioER.market != null && portfolioER.sector != null && portfolioER.subsector != null
      ? portfolioER.market + portfolioER.sector + portfolioER.subsector
      : null;
  const portfolioVolatility = computePortfolioVolatility(tickerMetrics, weightMap);
  const portfolioVol = errors.length ? null : portfolioVolatility.value;

  // BRK.B and BRK-B are one stock; two share classes are two.
  const singleStock =
    new Set([...netted, ...droppedPositions].map((p) => normalizeTickerNotation(p.ticker.trim().toUpperCase())))
      .size === 1;
  const perTicker: PortfolioRiskComputationOk["perTicker"] = {};
  for (const ticker of resolvedTickers) {
    const m = tickerMetrics.get(ticker);
    const sym = symbolMap.get(ticker)!;
    const priceServed =
      singleStock &&
      options.rawPriceServed &&
      sym.is_modelled_class !== false &&
      !isRestrictedSourceSymbol(sym.symbol);
    const row: PortfolioRiskComputationOk["perTicker"][string] = {
      weight: weightMap.get(ticker)!,
      symbol: sym.symbol,
      teo: tickerTeos.get(ticker) ?? null,
      sector_etf: sym.sector_etf ?? null,
      subsector_etf: sym.subsector_etf ?? null,
      l3_mkt_er: m?.l3_mkt_er ?? null,
      l3_sec_er: m?.l3_sec_er ?? null,
      l3_sub_er: m?.l3_sub_er ?? null,
      l3_res_er: m?.l3_res_er ?? null,
      vol_23d: m?.vol_23d ?? null,
      // Same price rules as /metrics/{ticker}, for one stock only. A class modelled through a
      // sibling (BRK-A through BRK-B) has no close of its own here; the
      // sibling's would be the wrong price.
      price_close: priceServed ? m?.price_close ?? null : null,
      ...(priceServed ? {} : { price_withheld: true }),
      ...(sym.is_modelled_class === false ? { modelled_ticker: sym.modelled_ticker ?? null } : {}),
      // Lstar-dispatched residual return + level pick. Surfaced on every
      // per-row payload (cheap — already in MetricsV3); the portfolio-level
      // Lstar-aware attribution further down uses these to dispatch ERs.
      lstar_rr: m?.lstar_rr ?? null,
      lstar_level: m?.lstar_level ?? null,
    };
    if (options.includeHedgeRatios && m) {
      row.l1_mkt_hr = m.l1_mkt_hr ?? null;
      row.l1_mkt_er = m.l1_mkt_er ?? null;
      row.l1_res_er = m.l1_res_er ?? null;
      row.l2_mkt_hr = m.l2_mkt_hr ?? null;
      row.l2_sec_hr = m.l2_sec_hr ?? null;
      row.l2_mkt_er = m.l2_mkt_er ?? null;
      row.l2_sec_er = m.l2_sec_er ?? null;
      row.l2_res_er = m.l2_res_er ?? null;
      row.l3_mkt_hr = m.l3_mkt_hr ?? null;
      row.l3_sec_hr = m.l3_sec_hr ?? null;
      row.l3_sub_hr = m.l3_sub_hr ?? null;

      const hedgeSnap = computeHedgeRecommendationSnapshot({
        lstar_level: m.lstar_level,
        l1_mkt_hr: row.l1_mkt_hr as number | null,
        l2_mkt_hr: row.l2_mkt_hr as number | null,
        l2_sec_hr: row.l2_sec_hr as number | null,
        l3_mkt_hr: row.l3_mkt_hr as number | null,
        l3_sec_hr: row.l3_sec_hr as number | null,
        l3_sub_hr: row.l3_sub_hr as number | null,
        l2_sec_er: row.l2_sec_er as number | null,
        l3_sub_er: m.l3_sub_er ?? null,
        user_segment: DEFAULT_USER_SEGMENT,
      });

      row.hedge_levels = buildHedgeLevels(m, {
        market_etf: "SPY",
        sector_etf: sym.sector_etf ?? null,
        subsector_etf: sym.subsector_etf ?? sym.sector_etf ?? null,
      }, {
        recommended_level: hedgeSnap.recommended_hedge_level,
        statistical_lstar: hedgeSnap.lstar,
        incomplete_levels: hedgeSnap.incomplete_levels,
      });
    }
    perTicker[ticker] = row;
  }

  let timeSeriesData: PortfolioRiskComputationOk["timeSeriesData"];
  if (options.timeSeries) {
    const startDate = new Date();
    startDate.setFullYear(startDate.getFullYear() - options.years);

    const symbols = [...new Set(resolvedTickers.map((t) => symbolMap.get(t)!.symbol))];
    const rows = await fetchBatchHistory(symbols, L3_ER_KEYS, {
      periodicity: "daily",
      startDate: startDate.toISOString().split("T")[0],
      orderBy: "asc",
    });

    // Two holdings can share one model symbol (GOOG and GOOGL): each row
    // belongs to every ticker on that symbol, not just the first.
    const tickersBySymbol = groupTickersBySymbol(resolvedTickers, (t) => symbolMap.get(t)?.symbol);
    const byDate = new Map<string, Map<string, Record<string, number | null>>>();
    for (const row of rows) {
      const tickers = tickersBySymbol.get(row.symbol);
      if (!tickers) continue;
      if (!byDate.has(row.teo)) byDate.set(row.teo, new Map());
      const dateMap = byDate.get(row.teo)!;
      for (const ticker of tickers) {
        if (!dateMap.has(ticker)) dateMap.set(ticker, {});
        dateMap.get(ticker)![row.metric_key] = row.metric_value;
      }
    }

    timeSeriesData = [];
    for (const [date, dateMap] of byDate) {
      const dayER = computePortfolioER(dateMap, weightMap);
      timeSeriesData.push({
        date,
        market_er: dayER.market,
        sector_er: dayER.sector,
        subsector_er: dayER.subsector,
        residual_er: dayER.residual,
        systematic_er:
          dayER.market != null && dayER.sector != null && dayER.subsector != null
            ? dayER.market + dayER.sector + dayER.subsector
            : null,
        er_coverage: dayER.er_coverage,
        data_quality_flags: dayER.data_quality_flags,
      });
    }
  }

  const fetchLatencyMs = Math.round(performance.now() - fetchStart);

  let portfolio_hedge_levels: HedgeLevelsBlock | undefined;
  let lstar_attribution: PortfolioLstarAttribution | undefined;
  if (options.includeHedgeRatios) {
    const weightsObj = Object.fromEntries(weightMap);
    const blocksByTicker: Record<string, HedgeLevelsBlock> = {};
    for (const t of resolvedTickers) {
      const hl = perTicker[t]?.hedge_levels as HedgeLevelsBlock | undefined;
      if (hl) blocksByTicker[t] = hl;
    }
    portfolio_hedge_levels = aggregatePortfolioHedgeLevels(weightsObj, blocksByTicker, errors.length > 0);
    // Lstar-aware variance attribution runs alongside the fixed-L3
    // `portfolioER` — both are reported so callers can compare. Only
    // populated when includeHedgeRatios=true because that's when the
    // L1/L2 ERs (needed for dispatch on names where lstar_level < 3)
    // are actually fetched.
    lstar_attribution = computePortfolioLstarAttribution(tickerMetrics, weightMap);
  }

  return {
    status: "ok",
    fetchLatencyMs,
    portfolioER,
    systematic,
    portfolioVol,
    erCoverage: portfolioER.er_coverage,
    volCoverage: portfolioVolatility.coverage,
    aggregation: "covered_weights_not_renormalized",
    data_quality_flags: [
      ...portfolioER.data_quality_flags,
      ...portfolioVolatility.data_quality_flags,
      ...(errors.length ? [PARTIAL_PORTFOLIO_FLAG] : []),
      ...(lstar_attribution?.data_quality_flags ?? []),
    ],
    portfolio_hedge_levels,
    lstar_attribution,
    weights: weightMap,
    perTicker,
    summary: {
      total_positions: tickers.length + droppedPositions.length,
      resolved: resolvedTickers.length,
      errors: errors.length,
    },
    errorsList: errors,
    timeSeriesData,
  };
}
