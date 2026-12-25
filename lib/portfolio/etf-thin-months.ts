import type { SurfacePortfolioRow, SurfacePortfolioSeries } from "@/lib/dal/funds-zarr-reader";

/** A month resting on this many covered holdings or fewer is not a fund return (Conrad, 2026-12-25). */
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
 * holding counts stay. `variance_shares` covers every month in the store, so it is null once any month is withheld.
 */
export function withholdThinMonths<T extends SurfacePortfolioSeries>(series: T): T & { n_months_withheld: number } {
  let withheld = 0;
  const rows = series.rows.map((row) => {
    const n = row.n_holdings_active;
    if (row.portfolio_gross_return == null || n == null || n > ETF_THIN_MONTH_MAX_HOLDINGS) return row;
    withheld++;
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

/** Date of the last month that has a return, or null when none does. */
export function lastReturnDate(series: SurfacePortfolioSeries): string | null {
  for (let i = series.rows.length - 1; i >= 0; i--) {
    if (series.rows[i]!.portfolio_gross_return != null) return series.rows[i]!.teo;
  }
  return null;
}
