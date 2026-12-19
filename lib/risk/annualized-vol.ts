/**
 * Annualized volatility (decimal fraction) from `stock_var`, the trailing
 * 252-day variance of daily returns. Null when the variance is missing or invalid.
 */
export function annualizedVolFromDailyVariance(dailyVariance: unknown): number | null {
  if (typeof dailyVariance !== "number" || !Number.isFinite(dailyVariance) || dailyVariance < 0) return null;
  return Math.sqrt(dailyVariance * 252);
}
