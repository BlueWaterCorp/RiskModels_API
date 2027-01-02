/**
 * Actual-history attribution series for subjects with dated holdings (13F
 * filers, funds).
 *
 * The series is the subject's reported books held at each report's weights and
 * priced daily. Two clocks place each book (`lag_basis`, both published in the
 * per-entity store):
 *
 *   report_date   period of report: a book is held from the first close after
 *                 its report date, whenever it was filed (default)
 *   available_at  filing availability: a book is held from the first trading
 *                 day after it was first filed, so no session uses a book
 *                 before it was public
 *
 * Neither clock fills a session with no book in force: its legs are null.
 *
 * First reliable date: the first session inside the coverage mask, a
 * two-threshold rule on the share of the book that is priced.
 *
 *   coverage(t)   share of the in-force book's value that is priced on t
 *   enter         coverage(t) >= 0.50   → in the mask
 *   exit          coverage(t) <  0.10   → out of the mask (no book in force → out)
 *   between       state unchanged; the first session is in only on a strong enter
 *
 * Funds: the published fund store already blanks sessions outside the fund
 * coverage mask (linked equity >= 50% of reported net assets to enter, < 10% to
 * exit, measured on books public by each month-end), so a session with a
 * finite return is in the mask and `coverage` reports the priced share of the
 * book. Filers: no published mask exists yet, so the same thresholds are
 * applied here to the session coverage of the 13F book (mapped share of the
 * reported value × priced share of the mapped book).
 *
 * Pure; no I/O.
 */

export const ACTUAL_HISTORY_COVERAGE_ENTER = 0.5;
export const ACTUAL_HISTORY_COVERAGE_EXIT = 0.1;

export const ACTUAL_HISTORY_LAG_BASES = ["report_date", "available_at"] as const;
export type ActualHistoryLagBasis = (typeof ACTUAL_HISTORY_LAG_BASES)[number];

const TIME_BASIS = {
  report_date: "period_of_report",
  available_at: "filing_available",
} as const satisfies Record<ActualHistoryLagBasis, string>;

/** Store attributes that identify the model run and conventions behind the series. */
export interface ActualHistoryModel {
  /** Funds_DAG schema version of the daily store. */
  store_schema_version: string | null;
  /** ERM3 cascade the legs come from. */
  cascade_basis: string | null;
  /** When the ERM3 stock returns behind the store were built. */
  erm3_source_as_of: string | null;
  /** Last report date of the holdings the store was built from. */
  holdings_through: string | null;
  /** Weights between report dates: drift (held at filed shares) or constant. */
  weighting: string | null;
  /** Unpriced holdings: renormalize (weights rescaled over priced names) or zero. */
  unpriced: string | null;
  /** Model version on the subject's latest synced row, when known. */
  model_version?: string | null;
}

export type ActualHistorySubject = "fund" | "filer";

/** One lag_basis column of the daily cube as read from the per-entity store. */
export interface DailyReturnsCube {
  teo: string[];
  gross_return: (number | null)[];
  l1_market: (number | null)[];
  l2_sector: (number | null)[];
  l3_subsector: (number | null)[];
  l3_residual: (number | null)[];
  /** Funds only: the style leg, which the fund store keeps out of l3_residual. */
  style_return: (number | null)[] | null;
  weight_coverage: (number | null)[] | null;
  /** Filers only: mapped share of the book's reported value. */
  mapping_coverage: (number | null)[] | null;
  /** Filers only: report date of the book in force each session. */
  holding_report_date: string[] | null;
  /** Store attributes; absent on cubes read before they were recorded. */
  model?: ActualHistoryModel | null;
  /** Sessions whose return is withheld while it is being rebuilt; their legs are already null. */
  withheld?: boolean[];
}

export interface ActualHistorySeries {
  teo: string[];
  gross: (number | null)[];
  market: (number | null)[];
  sector: (number | null)[];
  subsector: (number | null)[];
  residual: (number | null)[];
  /** Funds: the size/value style part of residual. */
  style?: (number | null)[];
  /** Funds: the stock-specific part of residual (residual = style + stock_specific). */
  stock_specific?: (number | null)[];
  /** Share of the in-force book priced that session (0–1). */
  coverage: (number | null)[];
  /** Report date of the book in force (filers); omitted for funds. */
  book_report_date?: (string | null)[];
}

export interface ActualHistory {
  history_kind: "actual";
  lag_basis: ActualHistoryLagBasis;
  time_basis: (typeof TIME_BASIS)[ActualHistoryLagBasis];
  frequency: "daily";
  first_reliable_date: string;
  first_reliable_rule: {
    coverage_enter: number;
    coverage_exit: number;
    coverage_measure: string;
    description: string;
  };
  start_date: string;
  end_date: string;
  n_periods: number;
  /** Sessions in the returned window that are outside the mask (null legs). */
  n_gap_periods: number;
  /** How many of those sessions are null because they are withheld while being rebuilt. */
  n_withheld_periods?: number;
  return_identity: string;
  model: ActualHistoryModel | null;
  series: ActualHistorySeries;
}

export interface ActualHistoryWindow {
  startDate?: string;
  endDate?: string;
}

const COVERAGE_MEASURE: Record<ActualHistorySubject, string> = {
  fund: "linked equity share of reported net assets, on books public by each month-end",
  filer: "mapped share of the 13F book's reported value times the priced share of the mapped book, per session",
};

function finite(x: number | null | undefined): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

/** Residual leg: the fund store splits style out of the stock-specific residual. */
function residualAt(cube: DailyReturnsCube, i: number): number | null {
  const l3 = cube.l3_residual[i];
  if (!finite(l3)) return null;
  if (cube.style_return) {
    const s = cube.style_return[i];
    return finite(s) ? s + l3 : null;
  }
  return l3;
}

function coverageAt(subject: ActualHistorySubject, cube: DailyReturnsCube, i: number): number | null {
  const w = cube.weight_coverage?.[i];
  if (subject === "fund") return finite(w) ? w : null;
  const m = cube.mapping_coverage?.[i];
  if (!finite(w) || !finite(m)) return null;
  return m * w;
}

/**
 * Two-threshold membership on a coverage series. NaN/null (no book in force)
 * exits. The first session is a member only on a strong enter.
 */
export function coverageHysteresis(
  coverage: (number | null)[],
  enter = ACTUAL_HISTORY_COVERAGE_ENTER,
  exit = ACTUAL_HISTORY_COVERAGE_EXIT,
): boolean[] {
  const out: boolean[] = new Array(coverage.length);
  let state = false;
  for (let i = 0; i < coverage.length; i++) {
    const c = coverage[i];
    if (!finite(c) || c < exit) state = false;
    else if (c >= enter) state = true;
    out[i] = state;
  }
  return out;
}

/**
 * Build the actual-history series. Returns null when no session is in the
 * mask (the subject has no reliable history). The window trims the output
 * after the first reliable date is set, so the date does not depend on it.
 */
export function buildActualHistory(
  subject: ActualHistorySubject,
  cube: DailyReturnsCube,
  window: ActualHistoryWindow = {},
  lagBasis: ActualHistoryLagBasis = "report_date",
): ActualHistory | null {
  const n = cube.teo.length;
  const coverage: (number | null)[] = new Array(n);
  const valid: boolean[] = new Array(n);
  const residual: (number | null)[] = new Array(n);
  for (let i = 0; i < n; i++) {
    coverage[i] = coverageAt(subject, cube, i);
    residual[i] = residualAt(cube, i);
    valid[i] =
      finite(cube.gross_return[i]) &&
      finite(cube.l1_market[i]) &&
      finite(cube.l2_sector[i]) &&
      finite(cube.l3_subsector[i]) &&
      residual[i] !== null;
  }
  // Funds: the store's blanking is the mask. Filers: apply the thresholds here.
  const member = subject === "fund" ? valid.slice() : coverageHysteresis(coverage);

  let first = -1;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (member[i] && valid[i]) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return null;
  // Withheld sessions at the end stay in the series as nulls, so the answer shows and counts them. A filer's session
  // outside the coverage rule is not served either way, so it does not count as withheld.
  const withheld = (cube.withheld ?? []).map((w, i) => w && (subject === "fund" || member[i]!));
  last = Math.max(last, withheld.lastIndexOf(true));

  let t0 = first;
  let t1 = last + 1;
  if (window.startDate) while (t0 < t1 && cube.teo[t0]! < window.startDate) t0++;
  if (window.endDate) while (t1 > t0 && cube.teo[t1 - 1]! > window.endDate) t1--;
  if (t0 >= t1) return null;

  const series: ActualHistorySeries = {
    teo: [],
    gross: [],
    market: [],
    sector: [],
    subsector: [],
    residual: [],
    coverage: [],
  };
  if (cube.holding_report_date) series.book_report_date = [];
  const styleSplit = subject === "fund" && cube.style_return !== null;
  if (styleSplit) {
    series.style = [];
    series.stock_specific = [];
  }
  let gaps = 0;
  for (let i = t0; i < t1; i++) {
    const keep = member[i] && valid[i];
    if (!keep) gaps++;
    series.teo.push(cube.teo[i]!);
    series.gross.push(keep ? cube.gross_return[i]! : null);
    series.market.push(keep ? cube.l1_market[i]! : null);
    series.sector.push(keep ? cube.l2_sector[i]! : null);
    series.subsector.push(keep ? cube.l3_subsector[i]! : null);
    series.residual.push(keep ? residual[i] : null);
    if (styleSplit) {
      series.style!.push(keep ? cube.style_return![i]! : null);
      series.stock_specific!.push(keep ? cube.l3_residual[i]! : null);
    }
    series.coverage.push(coverage[i] ?? null);
    if (series.book_report_date) {
      const d = cube.holding_report_date![i];
      series.book_report_date.push(d ? d : null);
    }
  }

  const enterPct = Math.round(ACTUAL_HISTORY_COVERAGE_ENTER * 100);
  const exitPct = Math.round(ACTUAL_HISTORY_COVERAGE_EXIT * 100);
  return {
    history_kind: "actual",
    lag_basis: lagBasis,
    time_basis: TIME_BASIS[lagBasis],
    frequency: "daily",
    first_reliable_date: cube.teo[first]!,
    first_reliable_rule: {
      coverage_enter: ACTUAL_HISTORY_COVERAGE_ENTER,
      coverage_exit: ACTUAL_HISTORY_COVERAGE_EXIT,
      coverage_measure: COVERAGE_MEASURE[subject],
      description:
        `First session whose reported book has at least ${enterPct}% of its weight covered; ` +
        `sessions after it are dropped while coverage is below ${exitPct}% and return once it is back to ${enterPct}%.`,
    },
    start_date: series.teo[0]!,
    end_date: series.teo[series.teo.length - 1]!,
    n_periods: series.teo.length,
    n_gap_periods: gaps,
    n_withheld_periods: withheld.slice(t0, t1).filter(Boolean).length,
    return_identity: styleSplit
      ? "gross = market + sector + subsector + residual; residual = style + stock_specific"
      : "gross = market + sector + subsector + residual",
    model: cube.model ?? null,
    series,
  };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse `start_date` / `end_date` query params; an error string when invalid. */
export function parseActualHistoryWindow(
  params: URLSearchParams,
): { ok: true; window: ActualHistoryWindow } | { ok: false; error: string } {
  const startDate = params.get("start_date") ?? undefined;
  const endDate = params.get("end_date") ?? undefined;
  if (startDate && !ISO_DATE.test(startDate)) return { ok: false, error: "start_date must be YYYY-MM-DD" };
  if (endDate && !ISO_DATE.test(endDate)) return { ok: false, error: "end_date must be YYYY-MM-DD" };
  if (startDate && endDate && startDate > endDate) {
    return { ok: false, error: "start_date must be <= end_date" };
  }
  return { ok: true, window: { startDate, endDate } };
}

/**
 * Parse `lag_basis` (default report_date). `available_date` is accepted for
 * `available_at`, the spelling the holdings route uses for the same clock.
 */
export function parseLagBasis(
  params: URLSearchParams,
): { ok: true; lagBasis: ActualHistoryLagBasis } | { ok: false; error: string } {
  const raw = params.get("lag_basis");
  if (raw === null || raw === "" || raw === "report_date") return { ok: true, lagBasis: "report_date" };
  if (raw === "available_at" || raw === "available_date") return { ok: true, lagBasis: "available_at" };
  return { ok: false, error: "lag_basis must be report_date or available_at" };
}
