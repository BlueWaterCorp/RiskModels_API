import type { SurfacePortfolioRow, SurfacePortfolioSeries } from "@/lib/dal/funds-zarr-reader";

/**
 * A month with `n_holdings_active` at or below this is not a fund return (Conrad, 2026-12-25). The count includes
 * holdings whose return was missing that month; the store has no count of those that contributed.
 */
export const ETF_THIN_MONTH_MAX_HOLDINGS = 3;

const RETURN_FIELDS = [
  "portfolio_gross_return",
  "portfolio_market_return",
  "portfolio_sector_return",
  "portfolio_subsector_return",
  "portfolio_style_return",
  "portfolio_idiosyncratic_return",
  "identity_residual",
];

/**
 * Null the returns of an ETF's thin months: one stock's +82% must not read as the fund's. The row, its date and its
 * holding counts stay. `variance_shares` covers every month in the store, so pass the whole series: it is null once
 * any month is withheld, and must be decided before a date filter.
 */
export function withholdThinMonths<T extends SurfacePortfolioSeries>(series: T): T & { n_months_withheld: number } {
  let withheld = 0;
  const rows = series.rows.map((row) => {
    const n = row.n_holdings_active;
    const noReturn = row.portfolio_gross_return == null;
    if (!noReturn && (n == null || n > ETF_THIN_MONTH_MAX_HOLDINGS)) return row;
    // A month without a total has no parts either; only a month that had a return counts as withheld.
    if (!noReturn) withheld++;
    const blank = Object.fromEntries(RETURN_FIELDS.filter((f) => f in row).map((f) => [f, null]));
    return { ...row, ...blank } as SurfacePortfolioRow;
  });
  return {
    ...series,
    rows,
    variance_shares: withheld > 0 ? null : series.variance_shares,
    n_months_withheld: withheld,
  };
}

/** Keep the months in a date range (inclusive) and count the withheld ones among them. Null when none is in range. */
export function inDateRange<T extends SurfacePortfolioSeries & { n_months_withheld: number }>(
  series: T,
  full: SurfacePortfolioSeries,
  startDate?: string,
  endDate?: string,
): T | null {
  const keep = series.rows.map((r) => (!startDate || r.teo >= startDate) && (!endDate || r.teo <= endDate));
  const rows = series.rows.filter((_, i) => keep[i]);
  if (rows.length === 0) return null;
  const n_months_withheld = series.rows.filter(
    (r, i) => keep[i] && r.portfolio_gross_return == null && full.rows[i]!.portfolio_gross_return != null,
  ).length;
  return { ...series, rows, n_rows: rows.length, n_months_withheld };
}

/** Date of the last month that has a return, or null when none does. */
export function lastReturnDate(series: SurfacePortfolioSeries): string | null {
  for (let i = series.rows.length - 1; i >= 0; i--) {
    if (series.rows[i]!.portfolio_gross_return != null) return series.rows[i]!.teo;
  }
  return null;
}
