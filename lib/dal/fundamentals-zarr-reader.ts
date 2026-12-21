/**
 * PIT reader for the quarterly fundamentals panel (internal store) on GCS.
 *
 * Mirrors ERM3/erm3/shared/fundamentals_reader.py — the accessor SSOT. Do not
 * re-derive conventions here; any change to TTM pairing, guards, or the PIT
 * gate must land in the Python reader first and be ported faithfully:
 *   - PIT gate: a row is visible iff its filed_date is present AND <= as_of.
 *     Never "latest". (pit_period_indices)
 *   - TTM: FLOW concepts sum the trailing 4 FINITE quarters; STOCK concepts are
 *     point-in-time (latest finite) or trailing-4 AVERAGE for the ROE/ROA
 *     denominator. Fewer than 4 finite quarters → NaN. (ttm_sum / ttm_avg)
 *   - Guards: equity <= 0 → NaN, debt <= 0 → NaN, missing betas → NaN. Never
 *     clip. (cost_of_debt / roe_ttm / economic_profit)
 *   - Windows look at the last 8 visible quarters so TTM can find 4 finite
 *     values when the newest quarter is only partially reported.
 *
 * LICENSING: raw line items are EODHD-primary and NOT redistributable, EXCEPT
 * per cell where the store serves a SEC-XBRL value (public). Those cells ship
 * inside `sec_facts`, gated one cell at a time by `secCellValue` (H.69 per-row
 * rule): an EODHD-served or empty cell never enters sec_facts. Everything else
 * that leaves the server still goes through lib/api/fundamentals-contract.ts.
 * A raw EODHD plane must never be attached flat to a response object. Never
 * expose bucket paths or store names in errors or API JSON.
 *
 * Store layout (one whole-panel chunk per variable) makes a cold read heavy,
 * so the extracted single-symbol row pack is cached in Redis and all PIT
 * filtering / derivation happens per-request from the pack. Both Redis keys
 * carry the store's `store_version` root attr, and each pack is read from one
 * opened group (ERM3-97).
 */

import type { AbsolutePath, Readable } from "@zarrita/storage";
import { Storage } from "@google-cloud/storage";
import type { Bucket } from "@google-cloud/storage";
import { get, open, root, tryWithConsolidated, UnicodeStringArray } from "zarrita";
import type { Group } from "zarrita";
import { zarrCurrentTtlMs, zarrFundamentalsBasename } from "@/lib/zarr-config";
import { resolveZarrGcsPrefix, zarrPrefixCacheKey } from "./zarr-release-slots";
import {
  CACHE_TTL,
  generateCacheKey,
  getCache,
  setCache,
} from "@/lib/cache/redis";
import {
  COST_OF_DEBT_IMPUTATION_CORPORATE_SERIES,
  COST_OF_DEBT_IMPUTATION_METHOD,
  COST_OF_DEBT_IMPUTATION_RATING_SCOPE,
  COST_OF_DEBT_IMPUTATION_TREASURY_SERIES,
  SEC_FACT_CONCEPTS,
  decodeEquityBridgeInputs,
  secCellValue,
  type CostOfDebtImputation,
  type SecFactConcept,
  type SecFacts,
} from "@/lib/api/fundamentals-contract";

export const DEFAULT_ERP = 0.05; // documented request default; no ERP opinion is stored in the data
export const DEFAULT_TAX_RATE = 0.21;
export const MAX_FUNDAMENTALS_PERIODS = 40;

/** Trailing window width — 8 visible quarters, per fundamentals_reader.py. */
const TTM_WINDOW_QUARTERS = 8;

// ── Pure accessors (no I/O) — faithful ports of fundamentals_reader.py ──────

function finite(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** CAPM cost of equity = rf + beta_market * erp. The long-window valuation beta may be negative. */
export function costOfEquity(
  rfRate: number,
  betaMarket: number,
  erp: number = DEFAULT_ERP,
): number {
  if (!(finite(rfRate) && finite(betaMarket) && finite(erp))) return NaN;
  return rfRate + betaMarket * erp;
}

/** Realized cost of debt = interest_expense_ttm / total_debt.
 * Guards debt <= 0 or interest <= 0 → NaN (AAPL-class / GOOG data-gap — never 0%).
 * Bank deposit-interest caveat is disclosed at the API layer; this math does not invent a coupon. */
export function costOfDebt(interestExpenseTtm: number, totalDebt: number): number {
  if (!(finite(interestExpenseTtm) && finite(totalDebt)) || totalDebt <= 0) return NaN;
  if (interestExpenseTtm <= 0) return NaN;
  return interestExpenseTtm / totalDebt;
}

/**
 * WACC with BOOK-value weights (balance-sheet equity/debt) — deliberately, per
 * the Python SSOT; market-value weights are the caller's job. Debt leg is
 * tax-shielded; a no-debt firm collapses to equity-only (= ke). Positive book
 * debt with missing kd → NaN (never return wE*ke — that understates WACC).
 */
export function waccBookWeights(
  rfRate: number,
  betaMarket: number,
  interestExpenseTtm: number,
  totalEquity: number,
  totalDebt: number,
  taxRate: number,
  erp: number = DEFAULT_ERP,
): number {
  const ke = costOfEquity(rfRate, betaMarket, erp);
  const kd = costOfDebt(interestExpenseTtm, totalDebt);
  return waccBookWeightsFromKd(ke, kd, totalEquity, totalDebt, taxRate);
}

/**
 * Book-weight WACC from already-derived component costs. Exported so the HQM
 * proxy can remain visibly separate from strict reported-data Kd.
 */
export function waccBookWeightsFromKd(
  costOfEquityRate: number,
  costOfDebtRate: number,
  totalEquity: number,
  totalDebt: number,
  taxRate: number,
): number {
  const ke = costOfEquityRate;
  const kd = costOfDebtRate;
  const E = finite(totalEquity) ? totalEquity : NaN;
  const D = finite(totalDebt) ? totalDebt : NaN;
  if (!(Number.isFinite(E) && Number.isFinite(D))) return NaN;
  const cap = E + D;
  if (cap <= 0 || !Number.isFinite(ke)) return NaN;
  const wE = E / cap;
  const wD = D / cap;
  if (wD <= 0) return ke;
  if (!Number.isFinite(kd)) return NaN;
  return wE * ke + wD * kd * (1.0 - taxRate);
}

interface DebtImputationResult {
  value: number | null;
  provenance: CostOfDebtImputation;
}

/**
 * Treasury HQM reference month M becomes usable on day 10 of M+1.
 * Recheck that publication lag at read time so an upstream sampling regression
 * cannot introduce look-ahead into a period-end valuation.
 */
function hqmReferenceMonthEligible(referenceMonth: string, periodEndDate: string): boolean {
  const match = /^(\d{4})-(\d{2})-01$/.exec(referenceMonth);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || month < 1 || month > 12) return false;
  const eligibleYear = month === 12 ? year + 1 : year;
  const eligibleMonth = month === 12 ? 1 : month + 1;
  const eligibleDate = `${String(eligibleYear).padStart(4, "0")}-${String(eligibleMonth).padStart(2, "0")}-10`;
  return eligibleDate <= periodEndDate;
}

function debtImputationProvenance(
  status: CostOfDebtImputation["status"],
  riskFreeRate: number | null,
  creditSpread: number | null,
  hqmSpotRate: number | null,
  hqmObservationDate: string | null,
): CostOfDebtImputation {
  return {
    status,
    method: COST_OF_DEBT_IMPUTATION_METHOD,
    risk_free_rate: riskFreeRate,
    credit_spread: creditSpread,
    hqm_spot_rate: hqmSpotRate,
    hqm_observation_date: hqmObservationDate,
    corporate_series: COST_OF_DEBT_IMPUTATION_CORPORATE_SERIES,
    treasury_series: COST_OF_DEBT_IMPUTATION_TREASURY_SERIES,
    rating_scope: COST_OF_DEBT_IMPUTATION_RATING_SCOPE,
  };
}

/**
 * PIT-lagged high-quality-market proxy for an AAPL-class null Kd.
 *
 * It is used only when trusted SEC debt is positive and strict reported-data
 * Kd is unavailable. The stored spread is monthly HQMCB10YR minus the
 * same-month GS10 monthly average; it is added to the separate period-end
 * point-in-time 10y Treasury strip. Month M becomes eligible on day 10 of M+1;
 * the reader independently enforces that lag. A reference month that was not
 * yet eligible at the row's period end leaves the proxy unavailable.
 */
export function buildCostOfDebtImputation(args: {
  strictCostOfDebt: number;
  totalDebt: number;
  periodEndDate: string;
  riskFree10y: number | null | undefined;
  hqmCreditSpread: number | null | undefined;
  hqmSpotRate: number | null | undefined;
  hqmObservationDate: string | null | undefined;
}): DebtImputationResult {
  const rf = finite(args.riskFree10y) ? args.riskFree10y : null;
  const spread = finite(args.hqmCreditSpread) ? args.hqmCreditSpread : null;
  const spot = finite(args.hqmSpotRate) ? args.hqmSpotRate : null;
  const observationDate = args.hqmObservationDate ?? null;

  if (Number.isFinite(args.strictCostOfDebt) || (finite(args.totalDebt) && args.totalDebt <= 0)) {
    return {
      value: null,
      provenance: debtImputationProvenance("not_needed", rf, spread, spot, observationDate),
    };
  }

  const usable =
    finite(args.totalDebt) &&
    args.totalDebt > 0 &&
    rf !== null &&
    spread !== null &&
    spread >= 0 &&
    spot !== null &&
    spot > 0 &&
    observationDate !== null &&
    hqmReferenceMonthEligible(observationDate, args.periodEndDate);
  if (!usable) {
    return {
      value: null,
      provenance: debtImputationProvenance("unavailable", rf, spread, spot, observationDate),
    };
  }

  return {
    value: rf + spread,
    provenance: debtImputationProvenance("used", rf, spread, spot, observationDate),
  };
}

/** ROE = net_income_ttm / avg trailing-4Q equity. Guard avg <= 0 → NaN, never clip. */
export function roeTtm(netIncomeTtm: number, avgTotalEquity: number): number {
  if (!(finite(netIncomeTtm) && finite(avgTotalEquity)) || avgTotalEquity <= 0) return NaN;
  return netIncomeTtm / avgTotalEquity;
}

/**
 * Economic profit = (roe_ttm - cost_of_equity) * total_equity (equity-charge
 * form; charge on point-in-time equity). Guard equity <= 0 → NaN.
 */
export function economicProfit(
  netIncomeTtm: number,
  avgTotalEquity: number,
  totalEquity: number,
  rfRate: number,
  betaMarket: number,
  erp: number = DEFAULT_ERP,
): number {
  const ke = costOfEquity(rfRate, betaMarket, erp);
  const re = roeTtm(netIncomeTtm, avgTotalEquity);
  if (!(Number.isFinite(ke) && Number.isFinite(re) && finite(totalEquity)) || totalEquity <= 0) {
    return NaN;
  }
  return (re - ke) * totalEquity;
}

// ── Capital-return ratios (Phase 2) — the reinvestment inputs for economic-profit models ──
// All computed from SEC-served TTM flows. These are DERIVED analytics (redistributable), so they
// use the served value of each concept, not the per-cell SEC gate that guards the raw line items.
// A ratio over non-positive earnings is not meaningful, so `net_income_ttm <= 0 → NaN` (matching
// the equity<=0 guard on ROE); the caller sees null, not a misleading negative payout.
//
// DIVIDEND BASIS = CASH PAID. These are shareholder-return metrics, so they use dividends_paid,
// which is denser than dividends_declared (many filers — Apple, Exxon — tag only paid). The
// distinction matters: dividends DECLARED (accrual) is what drives the retained-earnings
// roll-forward, and it is exposed RAW in sec_facts for a modeller who needs exact RE dynamics.
// retention_ratio here is therefore a CASH-basis reinvestment proxy (1 - cash payout), which
// equals the accrual retention up to declaration-vs-payment timing.

/** dividends_paid_ttm / net_income_ttm — cash dividends as a share of earnings. */
export function payoutRatio(dividendsPaidTtm: number, netIncomeTtm: number): number {
  if (!(finite(dividendsPaidTtm) && finite(netIncomeTtm)) || netIncomeTtm <= 0) return NaN;
  return dividendsPaidTtm / netIncomeTtm;
}

/** 1 - cash payout = the reinvestment-rate proxy `b`. NaN whenever payout is NaN. */
export function retentionRatio(dividendsPaidTtm: number, netIncomeTtm: number): number {
  const p = payoutRatio(dividendsPaidTtm, netIncomeTtm);
  return Number.isFinite(p) ? 1 - p : NaN;
}

/** share_repurchases_ttm / net_income_ttm — buybacks as a share of earnings. */
export function buybackRatio(shareRepurchasesTtm: number, netIncomeTtm: number): number {
  if (!(finite(shareRepurchasesTtm) && finite(netIncomeTtm)) || netIncomeTtm <= 0) return NaN;
  return shareRepurchasesTtm / netIncomeTtm;
}

/** (dividends_paid + share_repurchases) / net_income — total cash returned per $ earned. */
export function totalPayoutRatio(
  dividendsPaidTtm: number,
  shareRepurchasesTtm: number,
  netIncomeTtm: number,
): number {
  if (
    !finite(dividendsPaidTtm) ||
    !finite(shareRepurchasesTtm) ||
    !finite(netIncomeTtm) ||
    netIncomeTtm <= 0
  ) return NaN;
  return (dividendsPaidTtm + shareRepurchasesTtm) / netIncomeTtm;
}

/** Sustainable growth g = retention * ROE — the internally-funded equity growth rate. */
export function sustainableGrowth(retention: number, roe: number): number {
  if (!(Number.isFinite(retention) && Number.isFinite(roe))) return NaN;
  return retention * roe;
}

/** SUM of the last `minQuarters` finite FLOW values. NaN if fewer are finite. */
export function ttmSum(values: (number | null)[], minQuarters = 4): number {
  const fin = values.filter(finite);
  if (fin.length < minQuarters) return NaN;
  return fin.slice(-minQuarters).reduce((a, b) => a + b, 0);
}

/** AVERAGE of the last `minQuarters` finite STOCK values. NaN if fewer are finite. */
export function ttmAvg(values: (number | null)[], minQuarters = 4): number {
  const fin = values.filter(finite);
  if (fin.length < minQuarters) return NaN;
  const w = fin.slice(-minQuarters);
  return w.reduce((a, b) => a + b, 0) / w.length;
}

/** Most-recent finite value (point-in-time STOCK read). NaN if none finite. */
export function latestFinite(values: (number | null)[]): number {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (finite(v)) return v;
  }
  return NaN;
}

/**
 * SEC-recipe completeness floor. `total_debt_sec` must be at least this
 * multiple of the EODHD borrowings figure (`total_debt`) to be trusted;
 * below it, the recipe missed a borrowings component.
 *
 * SEC debt is borrowings + finance leases + operating leases — a SUPERSET of
 * EODHD's borrowings-only figure — so it should never sit materially below
 * that figure. 0.90 allows definitional noise; 0.50 is the coverage-preserving
 * alternative. Measured on the built store, ~12% of cross-checkable cells have
 * SEC below a tenth of EODHD (median $20M vs $969M), every year 2009–2026.
 * Serving those unguarded turns ~2.4x leverage into ~0.05x.
 */
export const SEC_DEBT_COMPLETENESS_FLOOR = 0.9;

/**
 * Trust a SEC debt cell only when it clears the completeness floor against
 * EODHD borrowings. Returns NaN when the recipe under-captured. EODHD is for
 * detection only — never served. Cells with no EODHD counterpart cannot be
 * cross-checked and pass on the SEC recipe alone.
 */
export function trustSecDebt(debtSec: number, debtEodhd: number): number {
  if (!Number.isFinite(debtSec)) return NaN;
  if (
    Number.isFinite(debtEodhd) &&
    debtEodhd > 0 &&
    debtSec < SEC_DEBT_COMPLETENESS_FLOOR * debtEodhd
  ) {
    return NaN;
  }
  return debtSec;
}

// ── Row pack (internal) ──────────────────────────────────────────────────────

/** Variables read from the store. Raw planes are compute inputs ONLY. */
const PACK_VARS = [
  "revenue",
  "net_income",
  "total_assets",
  "total_equity",
  "total_debt",
  "cash_from_operations",
  "capital_expenditures",
  "interest_expense",
  "beta_market",
  "beta_sector",
  "beta_subsector",
  "beta_source",
] as const;

type PackVar = (typeof PACK_VARS)[number];

/**
 * Risk-free tenor strip (2026-07-06 store revision): the per-cell `rf_rate`
 * plane was REPLACED by six 1-D Treasury CMT variables `rf_3m..rf_30y` on the
 * period_end axis (rf does not vary by symbol). Default tenor `10y` follows
 * the store's `rf_default_tenor` attr — the valuation convention (equities are
 * long-duration claims; standard ERPs are measured over long-term bonds). A
 * caller selecting a short tenor must pair a bill-basis ERP or cost of capital
 * is understated (see the ds_fundamentals spec §Cost-of-capital layer).
 */
export const RF_TENORS = ["3m", "1y", "2y", "5y", "10y", "30y"] as const;
export type RfTenor = (typeof RF_TENORS)[number];
export const DEFAULT_RF_TENOR: RfTenor = "10y";

/** Single-symbol extract: full period axis + per-column stamps + variable rows. */
export interface FundamentalsRowPack {
  ticker: string;
  /** ISO dates for the full shared period_end axis. */
  periodEndDates: string[];
  /** ISO filed date per column; null where this symbol never reported. */
  filedDates: (string | null)[];
  /** 1=exact, 2=approx, 0/null=none — per column. */
  filedDateSource: (number | null)[];
  vars: Record<PackVar, (number | null)[]>;
  /** Raw SEC-facts concept values per column (value plane). Gated at row-build, not here. */
  secRaw: Record<SecFactConcept, (number | null)[]>;
  /** `{concept}_source` plane per column (0=none,1=EODHD,2=SEC us-gaap,3=SEC ifrs). */
  secSource: Record<SecFactConcept, (number | null)[]>;
  /** Equity-bridge residual per column (dollars); null on a symbol's first reported period. */
  bridgeResidual: (number | null)[];
  /** Equity-bridge inputs bitmask per column; decoded to component names at row-build. */
  bridgeInputs: (number | null)[];
  /** 1-D rf strip per tenor over the shared period_end axis (fraction, e.g. 0.0448). */
  rfCurve: Partial<Record<RfTenor, (number | null)[]>>;
  /** Treasury HQM 10y spot yield over the shared period_end axis. */
  hqm10ySpotRate: (number | null)[];
  /** Monthly HQMCB10YR spot less the same-month GS10 monthly average, PIT-lagged upstream. */
  hqm10yCreditSpread: (number | null)[];
  /** Reference-month stamp for each sampled HQM/GS10 pair, not its publication timestamp. */
  hqm10yObservationDates: (string | null)[];
}

/** Internal (pre-sanitize) row: allowlist fields only, numbers may be NaN→null later. */
export interface FundamentalsInternalRow {
  period_end_date: string;
  filed_date: string | null;
  filed_date_source: "exact" | "approx" | null;
  gross_margin: number | null;
  operating_margin: number | null;
  roe_ttm: number | null;
  roa_ttm: number | null;
  leverage_ratio: number | null;
  fcf_margin: number | null;
  payout_ratio: number | null;
  retention_ratio: number | null;
  buyback_ratio: number | null;
  total_payout_ratio: number | null;
  sustainable_growth: number | null;
  equity_bridge_residual: number | null;
  equity_bridge_inputs: string[];
  beta_market: number | null;
  beta_sector: number | null;
  beta_subsector: number | null;
  beta_source: "none" | "in-universe" | "out-of-universe" | "post-delisting" | null;
  rf_rate: number | null;
  cost_of_equity: number | null;
  cost_of_debt: number | null;
  cost_of_debt_imputed: number | null;
  cost_of_debt_imputation: CostOfDebtImputation;
  wacc: number | null;
  wacc_imputed: number | null;
  economic_profit: number | null;
  /** SEC-sourced raw line items for this period, gated per cell (H.69 per-row rule). */
  sec_facts: SecFacts;
}

/**
 * PIT visibility — port of pit_period_indices: only columns where THIS symbol
 * actually filed (filed_date present) AND filed_date <= asOf, ordered by
 * period_end ascending. ISO strings compare lexicographically.
 */
export function selectPitIndices(pack: FundamentalsRowPack, asOf: string): number[] {
  const idx: number[] = [];
  for (let i = 0; i < pack.periodEndDates.length; i++) {
    const filed = pack.filedDates[i];
    if (filed !== null && filed !== undefined && filed <= asOf) idx.push(i);
  }
  idx.sort((a, b) => (pack.periodEndDates[a]! < pack.periodEndDates[b]! ? -1 : 1));
  return idx;
}

const BETA_SOURCE_LABELS: Record<number, FundamentalsInternalRow["beta_source"]> = {
  0: "none",
  1: "in-universe",
  2: "out-of-universe",
  3: "post-delisting",
};

function toNull(v: number): number | null {
  return Number.isFinite(v) ? v : null;
}

/**
 * Derive the response rows from a pack. Each returned row is its own anchor:
 * betas/rf/point-in-time stocks come from that row's window; TTM aggregates
 * use up to the trailing 8 visible quarters ending at that row (so 4 finite
 * values survive a partially reported newest quarter — same intent as the
 * Python reader's n=8 window).
 */
export function buildFundamentalsRows(
  pack: FundamentalsRowPack,
  opts: { asOf: string; periods: number; erp: number; taxRate: number; rfTenor?: RfTenor },
): FundamentalsInternalRow[] {
  const rfByPeriod = pack.rfCurve[opts.rfTenor ?? DEFAULT_RF_TENOR];
  const visible = selectPitIndices(pack, opts.asOf);
  const periods = Math.max(1, Math.min(opts.periods, MAX_FUNDAMENTALS_PERIODS));
  const out: FundamentalsInternalRow[] = [];

  const windowVals = (name: PackVar, positions: number[]): (number | null)[] =>
    positions.map((i) => pack.vars[name][i] ?? null);
  // Capital-management concepts live in secRaw (the served plane value). Used here for DERIVED
  // ratios only — not gated, because derived analytics are redistributable.
  const secWindow = (name: SecFactConcept, positions: number[]): (number | null)[] =>
    positions.map((i) => pack.secRaw?.[name]?.[i] ?? null);

  for (let p = Math.max(0, visible.length - periods); p < visible.length; p++) {
    const i = visible[p]!;
    const windowPos = visible.slice(Math.max(0, p - (TTM_WINDOW_QUARTERS - 1)), p + 1);

    const niTtm = ttmSum(windowVals("net_income", windowPos));
    const ieTtm = ttmSum(windowVals("interest_expense", windowPos));
    const revTtm = ttmSum(windowVals("revenue", windowPos));
    const cfoTtm = ttmSum(windowVals("cash_from_operations", windowPos));
    const capexTtm = ttmSum(windowVals("capital_expenditures", windowPos));
    const divPaidTtm = ttmSum(secWindow("dividends_paid", windowPos));
    const buybackTtm = ttmSum(secWindow("share_repurchases", windowPos));
    const eqAvg = ttmAvg(windowVals("total_equity", windowPos));
    const assetsAvg = ttmAvg(windowVals("total_assets", windowPos));
    const eqLast = latestFinite(windowVals("total_equity", windowPos));
    // H.89.12: WACC / Kd / leverage use SEC component-sum total_debt_sec only —
    // never the EODHD total_debt plane (kept as a compute-input holdback).
    // Completeness guard: refuse when SEC sits materially below EODHD borrowings
    // (recipe under-captured). EODHD is detection-only; never served.
    const debtSec = latestFinite(secWindow("total_debt_sec", windowPos));
    const debtEodhd = latestFinite(windowVals("total_debt", windowPos));
    const debtLast = trustSecDebt(debtSec, debtEodhd);

    const rf = rfByPeriod?.[i] ?? NaN;
    const bm = pack.vars.beta_market[i] ?? NaN;
    const bsec = pack.vars.beta_sector[i] ?? NaN;
    const bsub = pack.vars.beta_subsector[i] ?? NaN;
    const bsrcRaw = pack.vars.beta_source[i];
    const strictCostOfDebt = costOfDebt(ieTtm, debtLast);
    const strictWacc = waccBookWeights(
      rf,
      bm,
      ieTtm,
      eqLast,
      debtLast,
      opts.taxRate,
      opts.erp,
    );
    const debtImputation = buildCostOfDebtImputation({
      strictCostOfDebt,
      totalDebt: debtLast,
      periodEndDate: pack.periodEndDates[i]!,
      riskFree10y: pack.rfCurve["10y"]?.[i],
      hqmCreditSpread: pack.hqm10yCreditSpread[i],
      hqmSpotRate: pack.hqm10ySpotRate[i],
      hqmObservationDate: pack.hqm10yObservationDates[i],
    });
    const imputedWacc =
      debtImputation.value === null
        ? NaN
        : waccBookWeightsFromKd(
            costOfEquity(rf, bm, opts.erp),
            debtImputation.value,
            eqLast,
            debtLast,
            opts.taxRate,
          );

    const roa =
      Number.isFinite(niTtm) && Number.isFinite(assetsAvg) && assetsAvg > 0
        ? niTtm / assetsAvg
        : NaN;
    const leverage =
      Number.isFinite(debtLast) && Number.isFinite(eqLast) && eqLast > 0
        ? debtLast / eqLast
        : NaN;
    const fcfMargin =
      Number.isFinite(cfoTtm) && Number.isFinite(capexTtm) && Number.isFinite(revTtm) && revTtm > 0
        ? (cfoTtm - capexTtm) / revTtm
        : NaN;

    const fdsRaw = pack.filedDateSource[i];
    const fds = fdsRaw === 1 ? "exact" : fdsRaw === 2 ? "approx" : null;

    // SEC facts for this period: a concept enters ONLY when secCellValue confirms its cell is
    // SEC-served (source plane 2/3). EODHD-served or empty cells are simply absent. This is the
    // single door raw values pass through.
    const secFacts: SecFacts = {};
    for (const concept of SEC_FACT_CONCEPTS) {
      const fact = secCellValue(concept, pack.secRaw?.[concept]?.[i], pack.secSource?.[concept]?.[i]);
      if (fact) secFacts[concept] = fact;
    }

    out.push({
      period_end_date: pack.periodEndDates[i]!,
      filed_date: pack.filedDates[i] ?? null,
      filed_date_source: fds,
      // Gross/operating margin inputs (gross profit, operating income) are not
      // in the Phase-1 store — null until the planes land upstream.
      gross_margin: null,
      operating_margin: null,
      roe_ttm: toNull(roeTtm(niTtm, eqAvg)),
      roa_ttm: toNull(roa),
      leverage_ratio: toNull(leverage),
      fcf_margin: toNull(fcfMargin),
      // Capital-return ratios (Phase 2) — reinvestment inputs for economic-profit models
      payout_ratio: toNull(payoutRatio(divPaidTtm, niTtm)),
      retention_ratio: toNull(retentionRatio(divPaidTtm, niTtm)),
      buyback_ratio: toNull(buybackRatio(buybackTtm, niTtm)),
      total_payout_ratio: toNull(totalPayoutRatio(divPaidTtm, buybackTtm, niTtm)),
      sustainable_growth: toNull(
        sustainableGrowth(retentionRatio(divPaidTtm, niTtm), roeTtm(niTtm, eqAvg)),
      ),
      equity_bridge_residual: toNull(
        finite(pack.bridgeResidual[i]) ? (pack.bridgeResidual[i] as number) : NaN,
      ),
      equity_bridge_inputs: decodeEquityBridgeInputs(pack.bridgeInputs[i]),
      beta_market: toNull(finite(bm) ? bm : NaN),
      beta_sector: toNull(finite(bsec) ? bsec : NaN),
      beta_subsector: toNull(finite(bsub) ? bsub : NaN),
      beta_source: finite(bsrcRaw) ? (BETA_SOURCE_LABELS[Math.round(bsrcRaw)] ?? null) : null,
      rf_rate: toNull(finite(rf) ? rf : NaN),
      cost_of_equity: toNull(costOfEquity(rf, bm, opts.erp)),
      cost_of_debt: toNull(strictCostOfDebt),
      cost_of_debt_imputed: debtImputation.value,
      cost_of_debt_imputation: debtImputation.provenance,
      wacc: toNull(strictWacc),
      wacc_imputed: toNull(imputedWacc),
      economic_profit: toNull(economicProfit(niTtm, eqAvg, eqLast, rf, bm, opts.erp)),
      sec_facts: secFacts,
    });
  }
  return out;
}

// ── Sensitivity grid (H.89.6) — erp × rf_tenor cost-of-capital grid ─────────

/** Canonical erp grid: brackets the 0.05 suggested default without editorializing. */
export const DEFAULT_ERP_GRID: readonly number[] = [0.03, 0.04, 0.05, 0.06, 0.07];

export interface SensitivityGridCell {
  cost_of_equity: number | null;
  wacc: number | null;
  wacc_imputed: number | null;
  economic_profit: number | null;
}

export interface SensitivityGrid {
  period_end_date: string;
  filed_date: string | null;
  erp_values: number[];
  rf_tenor_values: RfTenor[];
  tax_rate: number;
  /** Fixed debt-cost proxy shared by every ERP/rf-tenor cell. */
  cost_of_debt_imputed: number | null;
  cost_of_debt_imputation: CostOfDebtImputation;
  /** [erp_idx][tenor_idx], row-major over erp_values × rf_tenor_values. */
  cells: SensitivityGridCell[][];
}

/**
 * Cost-of-capital sensitivity grid for the latest PIT-visible period only
 * (grid across all historical periods would be unbounded cost for no
 * incremental use case — sensitivity is a "what if my assumptions were
 * different today" tool, not a time series). Reuses the same TTM window
 * inputs as `buildFundamentalsRows`'s last row and the already-loaded
 * `rfCurve` strip (all six tenors are read into the pack regardless of the
 * caller's single-row `rf_tenor`, so this is pure computation — no extra I/O).
 * Returns null when no PIT-visible period exists.
 */
export function buildSensitivityGrid(
  pack: FundamentalsRowPack,
  opts: {
    asOf: string;
    erpGrid: readonly number[];
    rfTenorGrid: readonly RfTenor[];
    taxRate: number;
  },
): SensitivityGrid | null {
  const visible = selectPitIndices(pack, opts.asOf);
  if (visible.length === 0) return null;
  const p = visible.length - 1;
  const i = visible[p]!;
  const windowPos = visible.slice(Math.max(0, p - (TTM_WINDOW_QUARTERS - 1)), p + 1);
  const windowVals = (name: PackVar, positions: number[]): (number | null)[] =>
    positions.map((pos) => pack.vars[name][pos] ?? null);

  const niTtm = ttmSum(windowVals("net_income", windowPos));
  const ieTtm = ttmSum(windowVals("interest_expense", windowPos));
  const eqAvg = ttmAvg(windowVals("total_equity", windowPos));
  const eqLast = latestFinite(windowVals("total_equity", windowPos));
  const debtSec = latestFinite(
    windowPos.map((pos) => pack.secRaw?.total_debt_sec?.[pos] ?? null),
  );
  const debtEodhd = latestFinite(windowVals("total_debt", windowPos));
  const debtLast = trustSecDebt(debtSec, debtEodhd);
  const bm = pack.vars.beta_market[i] ?? NaN;
  const strictCostOfDebt = costOfDebt(ieTtm, debtLast);
  const debtImputation = buildCostOfDebtImputation({
    strictCostOfDebt,
    totalDebt: debtLast,
    periodEndDate: pack.periodEndDates[i]!,
    riskFree10y: pack.rfCurve["10y"]?.[i],
    hqmCreditSpread: pack.hqm10yCreditSpread[i],
    hqmSpotRate: pack.hqm10ySpotRate[i],
    hqmObservationDate: pack.hqm10yObservationDates[i],
  });

  const cells: SensitivityGridCell[][] = opts.erpGrid.map((erp) =>
    opts.rfTenorGrid.map((tenor) => {
      const rf = pack.rfCurve[tenor]?.[i] ?? NaN;
      const ke = costOfEquity(rf, bm, erp);
      return {
        cost_of_equity: toNull(ke),
        wacc: toNull(waccBookWeights(rf, bm, ieTtm, eqLast, debtLast, opts.taxRate, erp)),
        wacc_imputed:
          debtImputation.value === null
            ? null
            : toNull(
                waccBookWeightsFromKd(
                  ke,
                  debtImputation.value,
                  eqLast,
                  debtLast,
                  opts.taxRate,
                ),
              ),
        economic_profit: toNull(economicProfit(niTtm, eqAvg, eqLast, rf, bm, erp)),
      };
    }),
  );

  return {
    period_end_date: pack.periodEndDates[i]!,
    filed_date: pack.filedDates[i] ?? null,
    erp_values: [...opts.erpGrid],
    rf_tenor_values: [...opts.rfTenorGrid],
    tax_rate: opts.taxRate,
    cost_of_debt_imputed: debtImputation.value,
    cost_of_debt_imputation: debtImputation.provenance,
    cells,
  };
}

// ── GCS plumbing (per-store, mirroring lib/dal/funds-zarr-reader.ts) ────────

let _storage: Storage | null = null;

function getGcs(): Storage {
  if (!_storage) {
    const raw = process.env.GCP_SERVICE_ACCOUNT_JSON?.trim();
    if (raw) {
      try {
        const credentials = JSON.parse(raw) as Record<string, unknown>;
        _storage = new Storage({ credentials });
      } catch {
        console.error("[fundamentals-zarr] GCP_SERVICE_ACCOUNT_JSON parse failed");
        _storage = new Storage();
      }
    } else {
      const keyFile = process.env.RISKMODELS_GCS_KEYFILE?.trim();
      _storage = keyFile ? new Storage({ keyFilename: keyFile }) : new Storage();
    }
  }
  return _storage;
}

class GcsZarrStore {
  constructor(
    private readonly bucket: Bucket,
    private readonly zarrObjectPrefix: string,
  ) {}

  async get(key: AbsolutePath): Promise<Uint8Array | undefined> {
    const rel = key.startsWith("/") ? key.slice(1) : key;
    const objectName = `${this.zarrObjectPrefix}/${rel}`.replace(/\/+/g, "/");
    try {
      const [buf] = await this.bucket.file(objectName).download();
      return new Uint8Array(buf);
    } catch (e: unknown) {
      const err = e as { code?: number };
      if (err?.code === 404) return undefined;
      console.error("[fundamentals-zarr] storage read failed");
      throw new Error("Zarr read failed");
    }
  }
}

async function openFundamentalsGroup(
  prefix: { bucket: string; basePath: string },
): Promise<{ grp: Group<Readable>; raw: GcsZarrStore } | null> {
  const fullPrefix = `${prefix.basePath}/${zarrFundamentalsBasename()}`
    .replace(/\/+/g, "/")
    .replace(/^\//, "");
  try {
    const bucket = getGcs().bucket(prefix.bucket);
    const raw = new GcsZarrStore(bucket, fullPrefix);
    const consolidated = await tryWithConsolidated(raw);
    const store = consolidated as unknown as Readable;
    const grp = (await open.v2(root(store), { kind: "group" })) as Group<Readable>;
    return { grp, raw };
  } catch {
    console.error("[fundamentals-zarr] open group failed");
    return null;
  }
}

/**
 * One opened fundamentals group and the `store_version` root attr it carries
 * (ERM3 #526: a fresh opaque id per build, republished to the same path).
 * Every Redis key derived from the store names this version, and every value
 * under such a key is read from this one group (ERM3-97), so a republish can
 * never pair a cached symbol index or row pack with another build's data.
 */
export interface OpenedFundamentalsStore {
  grp: Group<Readable>;
  storeVersion: string;
  /** The un-consolidated store, to re-read the published version uncached. */
  raw: GcsZarrStore;
}

/** Key marker for a store written before ERM3 #526 (no `store_version` attr). */
const UNVERSIONED_STORE = "unversioned";

function versionFromAttrs(attrs: unknown): string {
  const v = ((attrs ?? {}) as Record<string, unknown>).store_version;
  return typeof v === "string" && v.trim() ? v.trim() : UNVERSIONED_STORE;
}

function storeVersionOf(grp: Group<Readable>): string {
  return versionFromAttrs(grp.attrs);
}

/**
 * The store_version published at the path right now, read from .zmetadata
 * (the object the group was opened from), uncached. Null when unreadable.
 */
async function publishedStoreVersion(store: OpenedFundamentalsStore): Promise<string | null> {
  try {
    const bytes = await store.raw.get("/.zmetadata" as AbsolutePath);
    if (!bytes) return null;
    const meta = JSON.parse(new TextDecoder().decode(bytes)) as {
      metadata?: Record<string, unknown>;
    };
    return versionFromAttrs(meta.metadata?.[".zattrs"]);
  } catch {
    return null;
  }
}

/**
 * Thrown on a cache miss when the store was republished while this instance
 * held the previous build's group: the opened metadata is one build, but the
 * chunks just read may be the next one, so nothing read may be cached.
 */
class FundamentalsStoreMoved extends Error {}

/**
 * Before caching anything read on a miss: the version published now must
 * still be the version in the key. Chunks are fetched lazily from a fixed
 * path, so a republish inside the memo window would otherwise cache the new
 * build's bytes under the old build's key (ERM3-97 review).
 */
async function assertStoreUnmoved(store: OpenedFundamentalsStore): Promise<void> {
  const now = await publishedStoreVersion(store);
  if (now !== store.storeVersion) throw new FundamentalsStoreMoved();
}

// In-process memo of the opened store, so a warm instance does not re-read
// .zmetadata per request. It expires with the release-slot CURRENT TTL
// (ZARR_GCS_CURRENT_TTL_MS, 60 s). Within one TTL after a republish a warm
// instance still serves cached packs of the previous build under that build's
// own keys; a miss re-checks the published version before caching anything.
// When a reopen fails, the last good store is kept for one more TTL, as
// resolveZarrGcsPrefix keeps the last good CURRENT.
let _store: { key: string; at: number; store: OpenedFundamentalsStore } | null = null;
let _storeInflight: {
  key: string;
  token: object;
  promise: Promise<OpenedFundamentalsStore | null>;
} | null = null;

/** Test hook: forget the opened store. */
export function resetFundamentalsStoreCache(): void {
  _store = null;
  _storeInflight = null;
}

async function openFundamentalsStore(): Promise<OpenedFundamentalsStore | null> {
  const prefix = await resolveZarrGcsPrefix();
  const key = zarrPrefixCacheKey(prefix);
  const t = Date.now();
  if (_store && _store.key === key && t - _store.at < zarrCurrentTtlMs()) return _store.store;
  if (_storeInflight && _storeInflight.key === key) return _storeInflight.promise;
  const token = {};
  const promise = (async (): Promise<OpenedFundamentalsStore | null> => {
    const opened = await openFundamentalsGroup(prefix);
    if (!opened) {
      // Transient failure: keep the last good store for one more TTL, else null.
      if (_store && _store.key === key) {
        console.error("[fundamentals-zarr] reopen failed; keeping the last opened store");
        _store = { ..._store, at: t };
        return _store.store;
      }
      return null;
    }
    const store = { grp: opened.grp, raw: opened.raw, storeVersion: storeVersionOf(opened.grp) };
    if (_storeInflight?.token === token) _store = { key, at: t, store };
    return store;
  })();
  _storeInflight = { key, token, promise };
  try {
    return await promise;
  } finally {
    if (_storeInflight?.promise === promise) _storeInflight = null;
  }
}

// ── CF datetime decoding ─────────────────────────────────────────────────────
// The store's datetime arrays are int64 offsets from ARBITRARY epochs chosen by
// the writer (e.g. "nanoseconds since 1884-05-28 22:43:41.128654848",
// "days since 2000-01-31"). Decode strictly from the `units` attr — never
// assume the unix epoch. NaT = INT64_MIN.

const NAT = -9223372036854775808n;

const UNIT_NS: Record<string, bigint> = {
  nanoseconds: 1n,
  microseconds: 1_000n,
  milliseconds: 1_000_000n,
  seconds: 1_000_000_000n,
  minutes: 60_000_000_000n,
  hours: 3_600_000_000_000n,
  days: 86_400_000_000_000n,
};

/** Parse a CF `units` attr into (epoch ns since unix epoch, ns per unit). */
function parseCfUnits(units: string): { epochNs: bigint; unitNs: bigint } | null {
  const m = units.match(
    /^(nanoseconds|microseconds|milliseconds|seconds|minutes|hours|days) since (\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2})(\.\d+)?)?/,
  );
  if (!m) return null;
  const unitNs = UNIT_NS[m[1]!];
  if (!unitNs) return null;
  const baseMs = Date.parse(`${m[2]}T${m[3] ?? "00:00:00"}Z`);
  if (!Number.isFinite(baseMs)) return null;
  let epochNs = BigInt(baseMs) * 1_000_000n;
  if (m[4]) {
    const fracNs = Math.round(parseFloat(m[4]) * 1e9);
    epochNs += BigInt(fracNs);
  }
  return { epochNs, unitNs };
}

function cfValueToIsoDate(v: bigint, epochNs: bigint, unitNs: bigint): string | null {
  if (v === NAT) return null;
  const ns = epochNs + v * unitNs;
  const ms = Number(ns / 1_000_000n);
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

interface ZarrChunkLike {
  data: unknown;
}

function unitsOf(arr: { attrs?: unknown }): string {
  const attrs = (arr.attrs ?? {}) as Record<string, unknown>;
  return typeof attrs.units === "string" ? attrs.units : "";
}

function decodeDates(d: unknown, units: string): (string | null)[] | null {
  const cf = parseCfUnits(units);
  if (d instanceof BigInt64Array) {
    if (cf) return Array.from(d, (v) => cfValueToIsoDate(v, cf.epochNs, cf.unitNs));
    // No/unknown units attr: treat as datetime64[ns] since unix epoch.
    return Array.from(d, (v) => cfValueToIsoDate(v, 0n, 1n));
  }
  if (ArrayBuffer.isView(d) && !(d instanceof Uint8Array)) {
    const nums = d as unknown as ArrayLike<number>;
    const epochNs = cf ? cf.epochNs : 0n;
    const unitNs = cf ? cf.unitNs : 1n;
    return Array.from(nums, (v) =>
      Number.isFinite(v) ? cfValueToIsoDate(BigInt(Math.trunc(v)), epochNs, unitNs) : null,
    );
  }
  return null;
}

function decodeStrings(d: unknown): string[] | null {
  if (d instanceof UnicodeStringArray) {
    const out: string[] = [];
    for (let i = 0; i < d.length; i++) out.push(String(d.get(i)).trim());
    return out;
  }
  if (Array.isArray(d)) return d.map((v) => String(v).trim());
  return null;
}

function decodeFloatsNullable(d: unknown): (number | null)[] | null {
  if (ArrayBuffer.isView(d) && !(d instanceof Uint8Array)) {
    const nums = d as unknown as ArrayLike<number>;
    return Array.from(nums, (v) => (Number.isFinite(v) ? v : null));
  }
  return null;
}

// ── Pack read + cache ────────────────────────────────────────────────────────

const FUNDAMENTALS_PACK_TTL = CACHE_TTL.HISTORICAL; // store refreshes weekly
const FUNDAMENTALS_NEGATIVE_TTL = CACHE_TTL.FREQUENT;
const EMPTY_SENTINEL = { __empty: true } as const;

async function readStringCoord(grp: Group<Readable>, name: string): Promise<string[] | null> {
  try {
    const arr = await open.v2(grp.resolve(name), { kind: "array" });
    const ch = (await get(arr, null)) as ZarrChunkLike | null;
    return decodeStrings(ch?.data);
  } catch {
    return null;
  }
}

/**
 * Resolve the symbol axis index for a ticker — collision-free `unique_ticker`
 * coord first (recycled display tickers alias >1 symbol; the bare ticker names
 * the canonical current holder, 'X#N' a prior holder), then display `ticker`
 * (first hit, matching the Python reader), then the `symbol` axis so internal
 * callers can address by bw_sym_id.
 */
async function resolveSymbolIndex(
  grp: Group<Readable>,
  ticker: string,
): Promise<number | null> {
  for (const coord of ["unique_ticker", "ticker", "symbol"] as const) {
    const values = await readStringCoord(grp, coord);
    if (!values) continue;
    const hit = values.findIndex((v) => v === ticker);
    if (hit >= 0) return hit;
  }
  return null;
}

async function readVarRow(
  grp: Group<Readable>,
  name: string,
  symIdx: number,
): Promise<{ data: unknown; units: string } | null> {
  try {
    const arr = await open.v2(grp.resolve(name), { kind: "array" });
    const ch = (await get(arr, [symIdx, null])) as ZarrChunkLike | null;
    if (!ch) return null;
    return { data: ch.data, units: unitsOf(arr) };
  } catch {
    return null;
  }
}

/** Whole 1-D variable on the period_end axis (the rf tenor strip has no symbol dim). */
async function readVar1d(
  grp: Group<Readable>,
  name: string,
): Promise<(number | null)[] | null> {
  try {
    const arr = await open.v2(grp.resolve(name), { kind: "array" });
    const ch = (await get(arr, null)) as ZarrChunkLike | null;
    return ch ? decodeFloatsNullable(ch.data) : null;
  } catch {
    return null;
  }
}

/** Whole 1-D CF-datetime variable on the period_end axis. */
async function readDateVar1d(
  grp: Group<Readable>,
  name: string,
): Promise<(string | null)[] | null> {
  try {
    const arr = await open.v2(grp.resolve(name), { kind: "array" });
    const ch = (await get(arr, null)) as ZarrChunkLike | null;
    return ch ? decodeDates(ch.data, unitsOf(arr)) : null;
  } catch {
    return null;
  }
}

/**
 * Resolve ticker → (symbol-axis index, bw_sym_id) for cache keying. Recycled
 * display tickers map two companies onto one string, so the row-pack cache is
 * keyed by the resolved identity — never the raw ticker — or two companies
 * would share a cache entry. Redis-cached so cache hits skip the coord reads.
 */
async function resolveRowIdentity(
  store: OpenedFundamentalsStore,
  ticker: string,
): Promise<{ symIdx: number; symbol: string } | null> {
  // v2 (ERM3-97): keyed by store_version, so a symbol index is only ever applied
  // to the build it was read from.
  const ck = generateCacheKey("fundamentals_zarr", "row_identity_v2", {
    ticker,
    store_version: store.storeVersion,
  });
  const hit = await getCache<{ symIdx: number; symbol: string } | typeof EMPTY_SENTINEL>(ck);
  if (hit !== null && hit !== undefined) {
    return (hit as { __empty?: boolean }).__empty === true
      ? null
      : (hit as { symIdx: number; symbol: string });
  }
  const { grp } = store;
  const symIdx = await resolveSymbolIndex(grp, ticker);
  const symbols = symIdx === null ? null : await readStringCoord(grp, "symbol");
  await assertStoreUnmoved(store);
  if (symIdx === null) {
    setCache(ck, EMPTY_SENTINEL, FUNDAMENTALS_NEGATIVE_TTL).catch(console.error);
    return null;
  }
  const resolved = { symIdx, symbol: symbols?.[symIdx] ?? ticker };
  setCache(ck, resolved, FUNDAMENTALS_PACK_TTL).catch(console.error);
  return resolved;
}

async function computeRowPack(
  grp: Group<Readable>,
  ticker: string,
  symIdx: number,
): Promise<FundamentalsRowPack | null> {
  // Period axis
  let periodEndDates: string[] | null = null;
  try {
    const arr = await open.v2(grp.resolve("period_end_date"), { kind: "array" });
    const ch = (await get(arr, null)) as ZarrChunkLike | null;
    const decoded = decodeDates(ch?.data, unitsOf(arr));
    periodEndDates = decoded ? decoded.map((v) => v ?? "") : null;
  } catch {
    periodEndDates = null;
  }
  if (!periodEndDates) return null;

  const filedRaw = await readVarRow(grp, "filed_date", symIdx);
  if (!filedRaw) return null;
  const filedDates = decodeDates(filedRaw.data, filedRaw.units);
  if (!filedDates) return null;

  const fdsRaw = await readVarRow(grp, "filed_date_source", symIdx);
  const filedDateSource = fdsRaw ? decodeFloatsNullable(fdsRaw.data) : null;

  const vars = {} as Record<PackVar, (number | null)[]>;
  for (const name of PACK_VARS) {
    const rowRaw = await readVarRow(grp, name, symIdx);
    const decoded = rowRaw ? decodeFloatsNullable(rowRaw.data) : null;
    vars[name] = decoded ?? new Array<number | null>(periodEndDates.length).fill(null);
  }

  // SEC-fact concepts: read the value plane AND its `{concept}_source` companion. A concept or
  // source plane absent from the store leaves an all-null column, so the gate simply omits it.
  const nulls = () => new Array<number | null>(periodEndDates.length).fill(null);
  const secRaw = {} as Record<SecFactConcept, (number | null)[]>;
  const secSource = {} as Record<SecFactConcept, (number | null)[]>;
  for (const concept of SEC_FACT_CONCEPTS) {
    const valRaw = await readVarRow(grp, concept, symIdx);
    const srcRaw = await readVarRow(grp, `${concept}_source`, symIdx);
    secRaw[concept] = (valRaw ? decodeFloatsNullable(valRaw.data) : null) ?? nulls();
    secSource[concept] = (srcRaw ? decodeFloatsNullable(srcRaw.data) : null) ?? nulls();
  }

  // Equity-bridge planes (Phase 3). Both are per-cell on the symbol row; residual is float
  // (null on a symbol's first period), inputs is a small-integer bitmask stored float32 (exact).
  const bridgeResRaw = await readVarRow(grp, "equity_bridge_residual", symIdx);
  const bridgeInRaw = await readVarRow(grp, "equity_bridge_inputs", symIdx);
  const bridgeResidual = (bridgeResRaw ? decodeFloatsNullable(bridgeResRaw.data) : null) ?? nulls();
  const bridgeInputs = (bridgeInRaw ? decodeFloatsNullable(bridgeInRaw.data) : null) ?? nulls();

  // rf tenor strip: six tiny 1-D arrays, read once per pack so any tenor is
  // served from cache. A missing tenor variable (pre-2026-07-06 store) leaves
  // that tenor absent → rf/CoC null, never a wrong-tenor substitute.
  const rfCurve: Partial<Record<RfTenor, (number | null)[]>> = {};
  for (const tenor of RF_TENORS) {
    const strip = await readVar1d(grp, `rf_${tenor}`);
    if (strip) rfCurve[tenor] = strip;
  }

  // Treasury HQM 10y proxy strip. All three planes are optional at read so
  // a rolling deploy against the pre-HQM store degrades to `unavailable`, not
  // a request failure. Cache v7 below prevents old packs from masking them.
  const nullNumbers = () => new Array<number | null>(periodEndDates.length).fill(null);
  const nullDates = () => new Array<string | null>(periodEndDates.length).fill(null);
  const hqm10ySpotRate = (await readVar1d(grp, "hqm_10y_spot_rate")) ?? nullNumbers();
  const hqm10yCreditSpread =
    (await readVar1d(grp, "hqm_10y_credit_spread")) ?? nullNumbers();
  const hqm10yObservationDates =
    (await readDateVar1d(grp, "hqm_10y_observation_date")) ?? nullDates();

  return {
    ticker,
    periodEndDates,
    filedDates,
    filedDateSource:
      filedDateSource ?? new Array<number | null>(periodEndDates.length).fill(null),
    vars,
    secRaw,
    secSource,
    bridgeResidual,
    bridgeInputs,
    rfCurve,
    hqm10ySpotRate,
    hqm10yCreditSpread,
    hqm10yObservationDates,
  };
}

async function readRowPackCached(ticker: string): Promise<FundamentalsRowPack | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await readRowPackOnce(ticker);
    } catch (e) {
      if (!(e instanceof FundamentalsStoreMoved)) throw e;
      // Republished mid-read: drop the old group and read the new build once.
      resetFundamentalsStoreCache();
    }
  }
  console.error("[fundamentals-zarr] store moved twice during one read");
  return null; // transient — nothing was cached
}

async function readRowPackOnce(ticker: string): Promise<FundamentalsRowPack | null> {
  // One opened group for the whole read: the identity and every plane of the
  // pack come from the build whose store_version is in both keys (ERM3-97).
  const store = await openFundamentalsStore();
  if (!store) return null; // transient open failure — don't negative-cache
  const identity = await resolveRowIdentity(store, ticker);
  if (identity === null) return null;
  // v3: pack shape changed 2026-07-10 (added secRaw/secSource for SEC-fact exposure).
  // Bumping the key invalidates v2 packs that lack those fields.
  // v6: 2026-07-18 — SEC_FACT_CONCEPTS gained ebitda_sec / eps_basic / shares_outstanding_sec;
  // v5 packs lack those secRaw/secSource columns.
  // v7: add Treasury HQM 10y spot/spread/observation-date strips for the
  // explicit cost-of-debt proxy. v6 packs cannot support provenance.
  // v8 (ERM3-97): keyed by store_version, so a republish to the same path is a
  // miss at once and never serves the previous build's pack.
  // v9 (RMAPI-54): a pack may now be read by symbol id, and older code serves the
  // pack's own ticker label, so the two must not share entries during a rollout.
  // Keyed by resolved bw_sym_id, not display ticker — recycled tickers alias
  // two companies onto one string and must not share a cache entry.
  const ck = generateCacheKey("fundamentals_zarr", "row_pack_v9", {
    symbol: identity.symbol,
    store_version: store.storeVersion,
  });
  const hit = await getCache<FundamentalsRowPack | typeof EMPTY_SENTINEL>(ck);
  if (hit !== null && hit !== undefined) {
    return (hit as { __empty?: boolean }).__empty === true
      ? null
      : (hit as FundamentalsRowPack);
  }
  const pack = await computeRowPack(store.grp, ticker, identity.symIdx);
  await assertStoreUnmoved(store);
  if (pack === null) {
    setCache(ck, EMPTY_SENTINEL, FUNDAMENTALS_NEGATIVE_TTL).catch(console.error);
  } else {
    setCache(ck, pack, FUNDAMENTALS_PACK_TTL).catch(console.error);
  }
  return pack;
}

/**
 * Whether the store lists this ticker: true, false, or null when it could not be
 * read. getFundamentalsForTicker returns null for a failed read as well as for a
 * missing ticker; only a definite false may let another key answer (RMAPI-54).
 */
export async function fundamentalsStoreHas(ticker: string): Promise<boolean | null> {
  try {
    const store = await openFundamentalsStore();
    if (!store) return null;
    let unread = false;
    for (const coord of ["unique_ticker", "ticker"] as const) {
      const values = await readStringCoord(store.grp, coord);
      // A missing chunk decodes as all-empty labels: that is unread, not absent.
      if (!values?.some((v) => v !== "")) unread = true;
      else if (values.includes(ticker)) return true;
    }
    if (unread) return null;
    await assertStoreUnmoved(store);
    return false;
  } catch (e) {
    console.error("[fundamentals-zarr] ticker presence check failed", e);
    return null;
  }
}

/** The store's display ticker for a symbol id, or null when absent or unreadable. */
export async function fundamentalsStoreTicker(symbol: string): Promise<string | null> {
  const store = await openFundamentalsStore();
  if (!store) return null;
  const [ids, tickers] = await Promise.all([
    readStringCoord(store.grp, "symbol"),
    readStringCoord(store.grp, "ticker"),
  ]);
  const i = ids?.indexOf(symbol) ?? -1;
  return i >= 0 ? tickers?.[i] || null : null;
}

/** Test hook: the cached row-pack read the public entry points use. */
export const _readRowPackCachedForTest = readRowPackCached;

// ── Public entry point ───────────────────────────────────────────────────────

export interface FundamentalsResult {
  ticker: string;
  rows: FundamentalsInternalRow[];
}

/**
 * PIT fundamentals rows for one ticker. Returns null when the ticker is not in
 * the store. Rows are internal — the route must pass them through
 * sanitizeFundamentalsRow before serializing.
 */
export async function getFundamentalsForTicker(
  ticker: string,
  opts: { asOf: string; periods: number; erp: number; taxRate: number; rfTenor?: RfTenor },
): Promise<FundamentalsResult | null> {
  const pack = await readRowPackCached(ticker);
  if (!pack) return null;
  // The pack is cached by security, so its own ticker is whichever label was asked for first.
  return { ticker, rows: buildFundamentalsRows(pack, opts) };
}

/**
 * Sensitivity-grid entry point — same cached row pack as `getFundamentalsForTicker`
 * (Redis-cached, so calling both for one request costs a single cold read).
 */
export async function getFundamentalsSensitivityGrid(
  ticker: string,
  opts: { asOf: string; erpGrid: readonly number[]; rfTenorGrid: readonly RfTenor[]; taxRate: number },
): Promise<SensitivityGrid | null> {
  const pack = await readRowPackCached(ticker);
  if (!pack) return null;
  return buildSensitivityGrid(pack, opts);
}
