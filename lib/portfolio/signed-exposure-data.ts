/**
 * Data loading for POST /api/portfolio/exposure. All math is in
 * ./signed-exposure.ts; this file resolves tickers, pins one model date,
 * fills L2/L3 hedge legs from Zarr where the latest table is empty, and
 * builds one aligned ETF covariance matrix ending on that date.
 */

import { type TickerRefusal } from "@/lib/identity/ticker-policy";
import { PARTIAL_PORTFOLIO_FLAG } from "@/lib/portfolio/portfolio-risk-core";
import {
  fetchBatchHistory,
  fetchBatchLatestSummary,
  resolveSymbolByTicker,
  resolveSymbolsByTickers,
  type SymbolRegistryRow,
  type V3MetricKey,
} from "@/lib/dal/risk-engine-v3";
import { SERVED_HISTORY_START, servedHistoryStartForKeys } from "@/lib/dal/served-history";
import { isKnownEtf, isRegisteredEtf } from "@/lib/dal/etf-register";
import {
  MARKET_ETF,
  computeSignedExposure,
  type DirectEtfInput,
  type EtfCovariance,
  type StockInput,
  type Basis,
  type ExposureWarning,
  isNetPosition,
} from "./signed-exposure";

const IN_CHUNK = 200;
/** Unresolved tickers retried one by one (notation variants like BRK.B). */
const MAX_FALLBACK_RESOLVES = 100;
const MIN_COV_OBS = 60;
/** as_of: how far back to look for each name's newest row (covers holidays and gaps). */
const AS_OF_SEARCH_DAYS = 10;

const STOCK_KEYS: V3MetricKey[] = [
  "stock_var",
  "l1_mkt_beta",
  "l1_mkt_hr",
  "l2_mkt_hr",
  "l2_sec_hr",
  "l3_mkt_hr",
  "l3_sec_hr",
  "l3_sub_hr",
  "l3_mkt_er",
  "l3_sec_er",
  "l3_sub_er",
  "l3_res_er",
  "l1_res_er",
  "l2_res_er",
  "lstar_level",
];
/**
 * Zarr has no `l1_mkt_beta` (it lives in ds_erm3_betas, chunked by full history),
 * and `fetchBatchHistory` returns nothing if any requested key is unsupported.
 * At L1 the only factor is SPY, so the L1 hedge ratio is exactly -beta
 * (verified 2026-10-08 against ds_erm3_betas at four dates, 311/311 exact).
 */
const ZARR_KEYS: V3MetricKey[] = STOCK_KEYS.filter((k) => k !== "l1_mkt_beta");
/**
 * as_of reads: the Zarr reader clamps a request to the latest served-history
 * floor across its keys, and `lstar_level` is served from 2013-01-01 while the
 * hedge ratios and residual shares start earlier. L* is therefore read on its
 * own so it cannot empty the model read; names without it fall back to L3.
 */
const AS_OF_MODEL_KEYS: V3MetricKey[] = ZARR_KEYS.filter((k) => k !== "lstar_level");
const AS_OF_LSTAR_KEYS: V3MetricKey[] = ["lstar_level"];

/**
 * Earliest supported as_of: the first date every model key (hedge ratios from
 * 2010-12-08, explained-risk / residual shares and stock_var from 2011-12-07)
 * is served, i.e. whose full estimation window is covered (lib/dal/served-history.ts).
 */
export const EXPOSURE_AS_OF_EARLIEST = servedHistoryStartForKeys(AS_OF_MODEL_KEYS);

/** 422 body for an as_of before EXPOSURE_AS_OF_EARLIEST; null otherwise. */
export function asOfBeforeEarliest(asOf: string | undefined) {
  if (!asOf || asOf >= EXPOSURE_AS_OF_EARLIEST) return null;
  const { hedge_ratio, explained_risk, lstar } = SERVED_HISTORY_START;
  return {
    error: "as_of before earliest supported date",
    message: `as_of=${asOf} is before ${EXPOSURE_AS_OF_EARLIEST}, the earliest date this endpoint supports.`,
    detail: `The earliest supported as_of is ${EXPOSURE_AS_OF_EARLIEST}. Model history is served from the first date whose full estimation window is covered: hedge ratios from ${hedge_ratio}, residual shares and stock variance from ${explained_risk}. Before ${lstar}, names under hedge_level lstar use L3 (L* levels are served from ${lstar}).`,
    as_of: asOf,
    history_available_from: EXPOSURE_AS_OF_EARLIEST,
  };
}

function withL1Beta(m: Record<string, number | null>): Record<string, number | null> {
  const hr = m.l1_mkt_hr;
  if (m.l1_mkt_beta == null && typeof hr === "number" && Number.isFinite(hr)) {
    return { ...m, l1_mkt_beta: hr === 0 ? 0 : -hr };
  }
  return m;
}

/** Legs that can be 0/null in security_history_latest while Zarr has them. */
const HR_OVERLAY_KEYS: V3MetricKey[] = ["l2_sec_hr", "l3_sec_hr", "l3_sub_hr"];
/** L* can be absent from security_history_latest until the ERM3 sync backfills it. */
const NULL_OVERLAY_KEYS: V3MetricKey[] = ["lstar_level"];

export interface ExposurePosition {
  ticker: string;
  value: number;
}

export interface DroppedPosition {
  ticker: string;
  value_usd: number;
  reason:
    | "symbol_not_found"
    | "etf_outside_priced_universe"
    | "no_risk_metrics"
    | "not_at_snapshot_teo"
    | "no_data_at_as_of"
    | "insufficient_history"
    | "resolution_degraded"
    | "etf_no_return_history_in_window"
    | TickerRefusal["code"];
  refusal?: TickerRefusal;
  teo?: string | null;
  /** Plain-English explanation of `reason`, for people reading the response. */
  detail?: string;
  /** For ETF reasons: the endpoint that describes what the fund supports. */
  see?: string;
}

export type EtfExclusionReason = "etf_outside_priced_universe" | "etf_no_return_history_in_window";

export interface EtfExclusion {
  ticker: string;
  reason: EtfExclusionReason;
  detail: string;
  see: string;
}

const etfSee = (ticker: string) => `/api/data/etf/${encodeURIComponent(ticker)}`;

const ETF_EXCLUSION_DETAIL: Record<EtfExclusionReason, string> = {
  etf_outside_priced_universe:
    "A known ETF, but not in the priced ETF universe: there are no daily returns for it in the model store, so it has no covariance or beta to SPY.",
  etf_no_return_history_in_window:
    "A priced ETF, but its daily returns do not cover every day of the covariance window (for example, it started trading inside the window), so it is left out of the covariance.",
};

/**
 * Why an ETF is not in the covariance. No returns at all: on the ERM3 register
 * (priced) means the gap is the window (e.g. as_of before the fund's start);
 * otherwise the fund is outside the priced universe. Some returns but gaps: the window.
 */
export function etfExclusion(ticker: string, hasAnyReturns: boolean): EtfExclusion {
  const reason: EtfExclusionReason =
    hasAnyReturns || isRegisteredEtf(ticker) ? "etf_no_return_history_in_window" : "etf_outside_priced_universe";
  return { ticker, reason, detail: ETF_EXCLUSION_DETAIL[reason], see: etfSee(ticker) };
}

/** One sentence per drop reason; `not_at_snapshot_teo` names both dates. */
export function dropDetail(d: DroppedPosition, snapshotTeo: string | null): string {
  if (d.refusal) return d.refusal.message;
  switch (d.reason) {
    case "ticker_reassigned":
    case "not_covered":
    case "not_common_class":
    case "registry_label_wrong":
      return "The requested ticker could not be safely modelled.";
    case "resolution_degraded":
      return "The ticker identity could not be verified.";
    case "etf_no_return_history_in_window":
      return ETF_EXCLUSION_DETAIL.etf_no_return_history_in_window;
    case "etf_outside_priced_universe":
      return ETF_EXCLUSION_DETAIL.etf_outside_priced_universe + " It is left out of the book.";
    case "symbol_not_found":
      return "Ticker not found in the RiskModels universe. Check the notation (e.g. BRK.B) and that it is a covered US stock or ETF.";
    case "no_risk_metrics":
      return "In the universe, but the risk model has no estimates for this name.";
    case "not_at_snapshot_teo":
      return `Model data for this name is dated ${d.teo ?? "another day"}, not the common model date ${snapshotTeo ?? ""}; every name in a request is read at one date.`;
    case "no_data_at_as_of":
      return "No model data in the ten days up to as_of (for example, not yet listed or not trading then).";
    case "insufficient_history":
      return "Fewer than 126 trading days of returns, so the risk model has no estimate for this name yet.";
  }
}

const explain = (dropped: DroppedPosition[], snapshotTeo: string | null) =>
  dropped.map((d) => ({ ...d, detail: dropDetail(d, snapshotTeo) }));

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

function isoMinusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function mode(values: string[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1); // allow-default: counter - first occurrence starts at zero
  let best: string | null = null;
  let bestN = 0;
  for (const [v, n] of counts) {
    if (n > bestN || (n === bestN && best !== null && v > best)) {
      best = v;
      bestN = n;
    }
  }
  return best;
}

/**
 * Bulk ticker → registry row, with per-ticker retries for notation variants.
 * Unresolved tickers past the retry limit are appended to `notRetried`.
 */
export async function resolveAll(
  tickers: string[],
  notRetried?: string[],
  refusals = new Map<string, TickerRefusal>(),
): Promise<Map<string, SymbolRegistryRow>> {
  const out = new Map<string, SymbolRegistryRow>();
  // Tickers the batch already ran through the most-recent-holder pass are
  // decided; retrying them one by one would only repeat that pass.
  const holderPassed = new Set<string>();
  for (const part of chunks(tickers, IN_CHUNK)) {
    const m = await resolveSymbolsByTickers(part, { holderPassed, refusals });
    for (const [k, v] of m) out.set(k.toUpperCase(), v);
  }
  const unresolved = tickers.filter((t) => !out.has(t) && !holderPassed.has(t.toUpperCase()) && !refusals.has(t.toUpperCase()));
  notRetried?.push(...unresolved.slice(MAX_FALLBACK_RESOLVES));
  const missing = unresolved.slice(0, MAX_FALLBACK_RESOLVES);
  const retried = await Promise.all(missing.map((t) => resolveSymbolByTicker(t, { refusals })));
  missing.forEach((t, i) => {
    const row = retried[i];
    if (row) out.set(t, row);
  });
  return out;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** One aligned panel of daily raw ETF returns, ending on `endTeo`; sample cov (N-1). */
export function buildEtfCovariance(
  returnsByEtf: Map<string, Map<string, number>>,
  endTeo: string,
  lookback: number,
): { cov: EtfCovariance | null; excluded: string[] } {
  const spy = returnsByEtf.get(MARKET_ETF);
  if (!spy) return { cov: null, excluded: [...returnsByEtf.keys()] };
  const dates = [...spy.keys()].filter((d) => d <= endTeo).sort().slice(-lookback);

  const etfs: string[] = [];
  const excluded: string[] = [];
  for (const [etf, series] of returnsByEtf) {
    if (dates.every((d) => finite(series.get(d)))) etfs.push(etf);
    else excluded.push(etf);
  }
  etfs.sort((a, b) => (a === MARKET_ETF ? -1 : b === MARKET_ETF ? 1 : a.localeCompare(b)));

  const n = dates.length;
  if (n < MIN_COV_OBS || etfs.length === 0) {
    return { cov: null, excluded: [...excluded, ...etfs] };
  }
  const cols = etfs.map((e) => dates.map((d) => returnsByEtf.get(e)!.get(d)!));
  const means = cols.map((c) => c.reduce((a, b) => a + b, 0) / n);
  const S = etfs.map(() => new Array<number>(etfs.length).fill(0));
  for (let i = 0; i < etfs.length; i++) {
    for (let j = i; j < etfs.length; j++) {
      let s = 0;
      for (let t = 0; t < n; t++) s += (cols[i]![t]! - means[i]!) * (cols[j]![t]! - means[j]!);
      S[i]![j] = S[j]![i] = s / (n - 1);
    }
  }
  return {
    cov: {
      etfs,
      S,
      start: dates[0] ?? null,
      end: dates[n - 1] ?? null,
      requested_n: lookback,
      effective_n: n,
    },
    excluded: excluded.sort(),
  };
}

export async function computePortfolioExposure(
  positions: ExposurePosition[],
  opts: {
    lookbackDays: number;
    basis?: Basis;
    asOf?: string;
    topContributors?: number | "all";
    includePositions?: boolean;
    submittedPositions?: ExposurePosition[];
    droppedOnTransition?: ReadonlyArray<{ value_usd: number }>;
  },
) {
  const submitted = opts.submittedPositions ?? positions;
  const inputGross = submitted.reduce((a, p) => a + Math.abs(p.value), 0);
  const tickers = [...new Set(positions.map((p) => p.ticker.toUpperCase()))];
  const notRetried: string[] = [];
  const refusals = new Map<string, TickerRefusal>();
  const registry = await resolveAll(tickers, notRetried, refusals);

  const dropped: DroppedPosition[] = [];
  const valueByTicker = new Map<string, number>();
  for (const p of positions) {
    const t = p.ticker.toUpperCase();
    valueByTicker.set(t, (valueByTicker.get(t) ?? 0) + p.value); // allow-default: accumulator - first position for a ticker starts at zero
  }
  const submittedValue = (ticker: string): number => {
    const value = valueByTicker.get(ticker);
    if (value === undefined) throw new Error(`missing submitted value for ${ticker}`);
    return value;
  };
  const stocksBySymbol = new Map<string, StockInput>();
  const direct = new Map<string, DirectEtfInput>();
  const directLabels = new Map<string, Set<string>>();
  // A renamed ETF resolves under both names (SPLG and SPYM). Holding both is one
  // position under the current name: two identical return columns would make the
  // covariance singular. Held alone, either name keeps the submitted label.
  const etfNames = new Map<string, Set<string>>();
  for (const row of registry.values()) {
    if ((row.asset_type ?? "").toLowerCase() !== "etf" || row.resolution_degraded) continue;
    etfNames.set(row.symbol, (etfNames.get(row.symbol) ?? new Set<string>()).add(row.ticker.toUpperCase()));
  }
  const etfKey = (row: SymbolRegistryRow): string => {
    const names = etfNames.get(row.symbol);
    const renamedPair = names !== undefined && names.size > 1;
    return (renamedPair ? (row.modelled_ticker ?? row.ticker) : row.ticker).toUpperCase();
  };
  for (const p of positions) {
    const t = p.ticker.toUpperCase();
    const row = registry.get(t);
    const refusal = refusals.get(t);
    if (!row || refusal || row.resolution_degraded) {
      if (!dropped.some((d) => d.ticker === t)) {
        // A fund on the ETF catalog or the ERM3 register that the symbol
        // registry cannot price is named as such, not as an unknown ticker.
        dropped.push(
          refusal ? { ticker: t, value_usd: submittedValue(t), reason: refusal.code, refusal }
            : row?.resolution_degraded ? { ticker: t, value_usd: submittedValue(t), reason: "resolution_degraded" }
            : isKnownEtf(t)
            ? { ticker: t, value_usd: submittedValue(t), reason: "etf_outside_priced_universe", see: etfSee(t) }
            : { ticker: t, value_usd: submittedValue(t), reason: "symbol_not_found" },
        );
      }
      continue;
    }
    if ((row.asset_type ?? "").toLowerCase() === "etf") {
      const key = etfKey(row);
      const cur = direct.get(key) ?? { ticker: key, value: 0 };
      cur.value += p.value;
      direct.set(key, cur);
      const labels = directLabels.get(key) ?? new Set<string>();
      labels.add(t);
      directLabels.set(key, labels);
      continue;
    }
    // Net by model security: two rows (or two share classes) of one symbol
    // are one position, so the residual term squares their sum.
    const cur = stocksBySymbol.get(row.symbol) ?? {
      symbol: row.symbol,
      tickers: [],
      value: 0,
      sector_etf: row.sector_etf ?? null,
      subsector_etf: row.subsector_etf ?? null,
      metrics: {},
    };
    if (!cur.tickers.includes(t)) cur.tickers.push(t);
    cur.value += p.value;
    stocksBySymbol.set(row.symbol, cur);
  }

  // ---- metrics at one model date --------------------------------------------------
  // Latest: security_history_latest, with Zarr filling empty legs below.
  // as_of: Zarr directly, each name's newest row on or before the requested date.
  const symbols = [...stocksBySymbol.keys()];
  const latest = new Map<string, { teo: string; metrics: Record<string, number | null> }>();
  if (opts.asOf) {
    // One read for the whole book, not IN_CHUNK batches: the reader fetches
    // and decodes each Zarr chunk (64 symbols × full history) once per call,
    // so batching by 200 names re-read most chunks once per batch.
    const window = {
      periodicity: "daily" as const,
      startDate: isoMinusDays(opts.asOf, AS_OF_SEARCH_DAYS),
      endDate: opts.asOf,
    };
    const [modelRows, lstarRows] = await Promise.all([
      fetchBatchHistory(symbols, AS_OF_MODEL_KEYS, window),
      fetchBatchHistory(symbols, AS_OF_LSTAR_KEYS, window),
    ]);
    const rows = [...modelRows, ...lstarRows];
    const bySym = new Map<string, Map<string, Record<string, number | null>>>();
    for (const r of rows) {
      const teo = r.teo.slice(0, 10);
      if (teo > opts.asOf) continue;
      const byTeo = bySym.get(r.symbol) ?? new Map<string, Record<string, number | null>>();
      const m = byTeo.get(teo) ?? {};
      m[r.metric_key] = r.metric_value;
      byTeo.set(teo, m);
      bySym.set(r.symbol, byTeo);
    }
    for (const [sym, byTeo] of bySym) {
      const teos = [...byTeo.keys()].sort().reverse();
      const teo = teos.find((t) => {
        const m = byTeo.get(t)!;
        return typeof m.l1_mkt_hr === "number" && Number.isFinite(m.l1_mkt_hr);
      });
      if (teo) latest.set(sym, { teo, metrics: withL1Beta(byTeo.get(teo)!) });
    }
  } else {
    for (const part of chunks(symbols, IN_CHUNK)) {
      for (const [k, v] of await fetchBatchLatestSummary(part)) latest.set(k, v);
    }
  }
  // One common model date for the whole book: the date most names share.
  let snapshotTeo = mode([...latest.values()].map((v) => v.teo));
  if (!snapshotTeo && direct.size > 0) {
    // ETF-only book: the newest SPY return on or before as_of (or today).
    snapshotTeo = await latestMarketTeo(opts.asOf ?? new Date().toISOString().slice(0, 10));
  }
  if (!snapshotTeo) {
    for (const stock of stocksBySymbol.values()) {
      for (const ticker of stock.tickers) {
        dropped.push({ ticker, value_usd: submittedValue(ticker), reason: opts.asOf ? "no_data_at_as_of" : "no_risk_metrics" });
      }
    }
    for (const labels of directLabels.values()) {
      for (const ticker of labels) dropped.push({ ticker, value_usd: submittedValue(ticker), reason: etfExclusion(ticker, false).reason });
    }
    return { error: "no_risk_metrics" as const, dropped: explain(dropped, null) };
  }

  // Fill hedge legs (and whole rows missing from the latest table) from Zarr at
  // exactly the snapshot date, never a neighbouring one.
  const needZarr = opts.asOf ? [] : symbols.filter((sym) => {
    const l = latest.get(sym);
    if (!l) return true;
    if (l.teo !== snapshotTeo) return false;
    return (
      HR_OVERLAY_KEYS.some((k) => {
        const v = l.metrics[k];
        return v == null || v === 0;
      }) || NULL_OVERLAY_KEYS.some((k) => l.metrics[k] == null)
    );
  });
  const zarrAtSnapshot = new Map<string, Record<string, number | null>>();
  for (const part of chunks(needZarr, IN_CHUNK)) {
    const rows = await fetchBatchHistory(part, ZARR_KEYS, {
      periodicity: "daily",
      startDate: snapshotTeo,
      endDate: snapshotTeo,
    });
    for (const r of rows) {
      if (r.teo.slice(0, 10) !== snapshotTeo) continue;
      const m = zarrAtSnapshot.get(r.symbol) ?? {};
      m[r.metric_key] = r.metric_value;
      zarrAtSnapshot.set(r.symbol, m);
    }
  }

  const stocks: StockInput[] = [];
  for (const [sym, s] of stocksBySymbol) {
    const l = latest.get(sym);
    const z = zarrAtSnapshot.get(sym);
    let metrics: Record<string, number | null> | null = null;
    if (l && l.teo === snapshotTeo) {
      metrics = {};
      for (const k of STOCK_KEYS) {
        const lv = l.metrics[k] ?? null;
        if (HR_OVERLAY_KEYS.includes(k) && (lv == null || lv === 0)) metrics[k] = z?.[k] ?? lv;
        else if (NULL_OVERLAY_KEYS.includes(k) && lv == null) metrics[k] = z?.[k] ?? null;
        else metrics[k] = lv;
      }
      metrics = withL1Beta(metrics);
    } else if (!l && z) {
      metrics = withL1Beta(Object.fromEntries(STOCK_KEYS.map((k) => [k, z[k] ?? null])));
    }
    if (!metrics) {
      for (const t of s.tickers) {
        dropped.push({
          ticker: t,
          value_usd: submittedValue(t),
          reason: l ? "not_at_snapshot_teo" : opts.asOf ? "no_data_at_as_of" : "no_risk_metrics",
          teo: l?.teo ?? null,
        });
      }
      continue;
    }
    // A model row with every estimate empty: the name has fewer than the 126
    // trading days ERM3 needs (MIN_PERIODS within its 252-day window).
    if (!STOCK_KEYS.some((k) => finite(metrics![k]))) {
      for (const t of s.tickers) {
        dropped.push({ ticker: t, value_usd: submittedValue(t), reason: "insufficient_history" });
      }
      continue;
    }
    stocks.push({ ...s, metrics });
  }

  // ---- ETF covariance -------------------------------------------------------------
  const etfUniverse = new Set<string>([MARKET_ETF]);
  for (const s of stocks) {
    if (s.sector_etf) etfUniverse.add(s.sector_etf.toUpperCase());
    if (s.subsector_etf) etfUniverse.add(s.subsector_etf.toUpperCase());
  }
  for (const d of direct.keys()) etfUniverse.add(d);
  const etfRegistry = await resolveAll([...etfUniverse]);
  const etfBySymbol = new Map<string, string>();
  for (const [t, row] of etfRegistry) if (!row.resolution_degraded) etfBySymbol.set(row.symbol, t);

  const returnsByEtf = new Map<string, Map<string, number>>();
  const startDate = isoMinusDays(snapshotTeo, Math.ceil(opts.lookbackDays * 1.6) + 10);
  for (const part of chunks([...etfBySymbol.keys()], IN_CHUNK)) {
    const rows = await fetchBatchHistory(part, ["returns_gross"], {
      periodicity: "daily",
      startDate,
      endDate: snapshotTeo,
    });
    for (const r of rows) {
      const etf = etfBySymbol.get(r.symbol);
      if (!etf || !finite(r.metric_value)) continue;
      const m = returnsByEtf.get(etf) ?? new Map<string, number>();
      m.set(r.teo.slice(0, 10), r.metric_value);
      returnsByEtf.set(etf, m);
    }
  }
  const { cov, excluded } = buildEtfCovariance(returnsByEtf, snapshotTeo, opts.lookbackDays);
  const noReturns = [...etfUniverse].filter((e) => !returnsByEtf.has(e));

  for (const [key, labels] of directLabels) {
    if (cov?.etfs.includes(key)) continue;
    for (const ticker of labels) {
      const refusal = refusals.get(ticker);
      dropped.push({
        ticker, value_usd: submittedValue(ticker),
        reason: refusal?.code ?? etfExclusion(key, returnsByEtf.has(key)).reason,
        ...(refusal ? { refusal } : {}),
      });
    }
  }
  const modelledEtfs = [...direct.keys()].filter((key) => cov?.etfs.includes(key)).length;
  if (stocks.length === 0 && modelledEtfs === 0) {
    return { error: "no_risk_metrics" as const, dropped: explain(dropped, snapshotTeo) };
  }

  const result = computeSignedExposure({
    stocks,
    directEtfs: [...direct.values()],
    inputGrossUsd: inputGross,
    cov,
    basis: opts.basis ?? "lstar",
    topContributors: opts.topContributors,
    includePositions: opts.includePositions,
  });

  const hasNetExposure = (d: { value_usd: number }) => isNetPosition(d.value_usd, inputGross);
  // Tickers of one model security that offset exactly leave no exposure unmodelled,
  // even when that security could not be modelled. The allowance is the most that
  // rounding can add when these lots are summed, in any order.
  const offsetsExactly = (g: { names: string[]; value_usd: number }) => {
    const lots = positions.filter((p) => g.names.includes(p.ticker.toUpperCase()));
    const gross = lots.reduce((sum, p) => sum + Math.abs(p.value), 0);
    return Math.abs(g.value_usd) <= lots.length * Number.EPSILON * gross;
  };
  // For those tickers the group's net decides; each one's own size does not.
  const groupOffsets = new Map(
    [
      ...[...stocksBySymbol.values()].map((s) => ({ names: s.tickers, value_usd: s.value })),
      ...[...directLabels].map(([key, labels]) => ({ names: [...labels], value_usd: direct.get(key)!.value })),
    ]
      .filter((g) => g.names.length > 1)
      .flatMap((g) => g.names.map((name) => [name, offsetsExactly(g)] as const)),
  );
  const leavesExposure = (d: DroppedPosition) => {
    const offsets = groupOffsets.get(d.ticker);
    return offsets === undefined ? hasNetExposure(d) : !offsets;
  };
  const partial = dropped.some(leavesExposure) || opts.droppedOnTransition?.some(hasNetExposure) || result.partial;
  const risk = partial && result.risk
    ? {
        ...result.risk,
        total: { ...result.risk.total, daily_variance_usd2: null, daily_vol_usd: null, annual_vol_usd: null },
      }
    : result.risk;
  const warnings: ExposureWarning[] = [...result.warnings];
  const netted = [
    ...stocks.map((s) => s.tickers),
    ...[...directLabels].filter(([key]) => cov?.etfs.includes(key)).map(([, labels]) => [...labels]),
  ].filter((names) => names.length > 1);
  if (netted.length) {
    warnings.push({
      code: "share_class_netted",
      message: "These tickers map to one model security and were netted into one position before risk was computed. A long in one and a short in the other shows only the net value, with no spread risk between them.",
      tickers: netted.flat(),
    });
  }
  const offSnapshot = dropped.filter((d) => d.reason === "not_at_snapshot_teo");
  if (offSnapshot.length) {
    warnings.push({
      code: "not_at_snapshot_teo",
      message: `Every name is read at one common model date (${snapshotTeo}). These names have no row on that date (see coverage.dropped for each name's own date) and are left out.`,
      tickers: offSnapshot.map((d) => d.ticker),
    });
  }
  if (notRetried.length) {
    warnings.push({
      code: "ticker_retry_limit",
      message: `More than ${MAX_FALLBACK_RESOLVES} tickers did not match directly; these were not retried under alternative notations (e.g. BRK.B / BRK-B) and are reported as symbol_not_found.`,
      tickers: notRetried,
    });
  }

  const long = submitted.filter((p) => p.value > 0).reduce((a, p) => a + p.value, 0);
  const short = submitted.filter((p) => p.value < 0).reduce((a, p) => a + p.value, 0);
  return {
    as_of: {
      requested_as_of: opts.asOf ?? null,
      metrics_source: opts.asOf ? "zarr" : "security_history_latest (Zarr fills empty hedge legs)",
      snapshot_teo: snapshotTeo,
      covariance_start: cov?.start ?? null,
      covariance_end: cov?.end ?? null,
      covariance_requested_n: opts.lookbackDays,
      covariance_effective_n: cov?.effective_n ?? null,
      vintage_aligned: cov?.end === snapshotTeo,
      etf_mapping: "current symbol registry (not point-in-time)",
    },
    book: {
      positions_submitted: submitted.length,
      gross_usd: Math.round(inputGross * 100) / 100,
      net_usd: Math.round((long + short) * 100) / 100,
      long_usd: Math.round(long * 100) / 100,
      short_usd: Math.round(short * 100) / 100,
      modelled_stocks: stocks.length,
      direct_etfs: modelledEtfs,
    },
    ...result,
    risk,
    ...(partial ? { partial: true, data_quality_flags: [...result.data_quality_flags, PARTIAL_PORTFOLIO_FLAG] } : {}),
    coverage: {
      ...result.coverage,
      dropped: explain(dropped, snapshotTeo),
      etfs_excluded_from_covariance: [...new Set([...excluded, ...noReturns])]
        .sort()
        .map((e) => etfExclusion(e, returnsByEtf.has(e))),
    },
    warnings,
  };
}

/** Newest date on or before `end` with a SPY return: the snapshot for a book with no stocks. */
async function latestMarketTeo(end: string): Promise<string | null> {
  const spy = (await resolveAll([MARKET_ETF])).get(MARKET_ETF);
  if (!spy) return null;
  const rows = await fetchBatchHistory([spy.symbol], ["returns_gross"], {
    periodicity: "daily",
    startDate: isoMinusDays(end, AS_OF_SEARCH_DAYS),
    endDate: end,
  });
  const teos = rows
    .filter((r) => finite(r.metric_value))
    .map((r) => r.teo.slice(0, 10))
    .filter((t) => t <= end)
    .sort();
  return teos.at(-1) ?? null;
}
