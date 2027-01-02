/**
 * Fund history that is withheld from responses while it is being rebuilt.
 *
 * The list is sealed (AES-256-GCM) in `lib/funds/history-holds.sealed.ts` and opened with FUND_HISTORY_HOLDS_KEY.
 * Write it with `scripts/seal-fund-history-holds.mjs`; an empty string there means nothing is withheld.
 *
 * Every read applies the list after its cache, so a change takes effect on deploy without a purge.
 * On Vercel a list that cannot be opened is an error, never "nothing withheld".
 */

import { createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";

import { SEALED_FUND_HISTORY_HOLDS } from "@/lib/funds/history-holds.sealed";
import { nextQuarterEnd, normalizeFilerId } from "@/lib/13f/filer-portfolio-quality";
import type { FundLatestRow, FundRow } from "@/lib/dal/funds-engine";

type DateRange = [from: string, to: string];

export interface FundHistoryHolds {
  /**
   * Per fund, sorted and disjoint. `b`: the holdings in force on date d are withheld when from <= d < to, and a return
   * dated d when from < d <= to (holdings earn from the day after their date). `a`: the same for returns on the
   * filing-availability clock.
   */
  funds: Record<string, { b: DateRange[]; a: DateRange[] }>;
  /** Style-box slug → calendar years whose value-weighted figures are withheld. */
  styles: Record<string, number[]>;
  /**
   * Limits on the filing-availability clock only; no other figure of the fund is affected. `lastServed`: returns dated
   * after it are withheld for every fund. `funds`: ranges per fund, with the meaning of `a` above.
   */
  filingClock?: { lastServed?: string; funds?: Record<string, DateRange[]> };
  /**
   * Long-short funds whose returns are not served for some dates: `b` on the default clock, `a` on the
   * filing-availability clock, with the meaning of the ranges above. Their filed holdings are served; figures that use
   * weights on net value (benchmark fit, concentration) are withheld for the books behind `b`, and for the
   * further month-ends in `books`.
   */
  longShort?: Record<string, { b: DateRange[]; a: DateRange[]; books?: string[] }>;
  /** Long-short funds whose hedge ratios are withheld, whatever their date. */
  hedge?: string[];
  /**
   * Funds and 13F filers whose returns are withheld for single dates, on both clocks: a return dated d when
   * from < d <= to. Withheld with it: the month or quarter that holds the date, and figures computed from a window
   * of returns that holds it. Holdings and figures of the holdings are not affected.
   */
  returns?: Record<string, DateRange[]>;
}

export const DATA_WITHHELD_CODE = "data_withheld";
export const LONG_SHORT_WITHHELD_CODE = "long_short_unavailable";
const WITHHELD_CODES: unknown[] = [DATA_WITHHELD_CODE, LONG_SHORT_WITHHELD_CODE];

const WITHHELD_MESSAGES = {
  fund: "Fund data for this date is withheld while it is being rebuilt",
  filer: "Filer data for this date is withheld while it is being rebuilt",
  style: "Value-weighted style-box data for this date is withheld while it is being rebuilt",
  long_short: "Holdings-based return, risk and hedge figures of this long-short fund are not available for this date",
};

export class FundDataWithheldError extends Error {
  readonly code: string;
  constructor(readonly scope: keyof typeof WITHHELD_MESSAGES = "fund") {
    super(WITHHELD_MESSAGES[scope]);
    this.name = "FundDataWithheldError";
    this.code = scope === "long_short" ? LONG_SHORT_WITHHELD_CODE : DATA_WITHHELD_CODE;
  }
}

/** The error for a fund whose returns, or figures built on them, are withheld. */
export function fundWithheldError(fundId: string): FundDataWithheldError {
  return new FundDataWithheldError(longShortHolds(fundId) || isHedgeHeld(fundId) ? "long_short" : "fund");
}

/** The error for a filer whose returns, or figures built on them, are withheld. */
export const filerWithheldError = () => new FundDataWithheldError("filer");

/** Response body for a request whose only answer is withheld. Serve with 404, which is not billed. */
export function dataWithheldBody(err: FundDataWithheldError, extra: Record<string, unknown> = {}) {
  return { error: err.message, code: err.code, ...extra };
}

/** A tool result that says the data is withheld; it is not billed. */
export function isDataWithheld(result: unknown): boolean {
  const r = result as { code?: unknown; detail?: { code?: unknown } | null } | null;
  return WITHHELD_CODES.includes(r?.code) || WITHHELD_CODES.includes(r?.detail?.code);
}

export function openHolds(sealed: string, keyB64: string): FundHistoryHolds {
  const raw = Buffer.from(sealed, "base64");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(gunzipSync(Buffer.concat([d.update(raw.subarray(28)), d.final()])).toString("utf8")) as FundHistoryHolds;
}

const NONE: FundHistoryHolds = { funds: {}, styles: {} };
let loaded: FundHistoryHolds | null = null;

function holds(): FundHistoryHolds {
  if (loaded) return loaded;
  if (!SEALED_FUND_HISTORY_HOLDS) return (loaded = NONE);
  const key = process.env.FUND_HISTORY_HOLDS_KEY?.trim();
  if (!key) {
    if (["production", "preview"].includes(process.env.VERCEL_ENV ?? "")) throw new Error("FUND_HISTORY_HOLDS_KEY is not set");
    console.warn("[history-holds] FUND_HISTORY_HOLDS_KEY is not set: no fund history is withheld in this environment");
    return (loaded = NONE);
  }
  return (loaded = openHolds(SEALED_FUND_HISTORY_HOLDS, key));
}

/** Tests only. */
export function setFundHistoryHoldsForTest(h: FundHistoryHolds | null): void {
  loaded = h;
}

const day = (d: string) => d.slice(0, 10);
const fundHolds = (id: string) => {
  const key = id.trim().toUpperCase();
  return key.startsWith("BW-FUND-") ? holds().funds[key] : undefined;
};

const longShortHolds = (id: string) => holds().longShort?.[id.trim().toUpperCase()];
const returnDates = (id: string) => holds().returns?.[id.trim().toUpperCase()];
const returnOn = (r: DateRange[] | undefined, d: string) => r?.some(([from, to]) => from < d && d <= to) ?? false;
const returnWithin = (r: DateRange[] | undefined, start: string, end: string) =>
  r?.some(([from, to]) => from < end && start <= to) ?? false;

/** Any withheld history at all: full-history figures of this fund are not served. */
export function hasHeldHistory(fundId: string): boolean {
  return fundHolds(fundId) !== undefined || (longShortHolds(fundId)?.b.length ?? 0) > 0 || returnDates(fundId) !== undefined;
}

export function isHedgeHeld(fundId: string): boolean {
  return holds().hedge?.includes(fundId.trim().toUpperCase()) ?? false;
}

/** Figures that weight the holdings of `date` on net value are withheld; the holdings themselves are not. */
export function isNetWeightHeld(fundId: string, date: string | null | undefined): boolean {
  const h = longShortHolds(fundId);
  if (!h || !date) return false;
  const d = day(date);
  return h.b.some(([from, to]) => from <= d && d < to) || (h.books?.includes(d) ?? false);
}

/** The holdings in force on `date` are withheld. */
export function isBookHeld(fundId: string, date: string | null | undefined): boolean {
  if (!date) return false;
  const d = day(date);
  return fundHolds(fundId)?.b.some(([from, to]) => from <= d && d < to) ?? false;
}

/** The return dated `date` is withheld. */
export function isReturnHeld(fundId: string, date: string, clock: "report_date" | "available_at" = "report_date"): boolean {
  const d = day(date);
  if (returnOn(returnDates(fundId), d)) return true;
  // Everything below is about funds; the limit on the filing clock names no fund, so it must not reach a filer.
  if (fundId.startsWith("BW-FILER-")) return false;
  const h = fundHolds(fundId);
  const ls = longShortHolds(fundId);
  if (clock === "report_date") return returnOn(h?.b, d) || returnOn(ls?.b, d);
  const limit = holds().filingClock;
  return (
    (limit?.lastServed !== undefined && d > limit.lastServed) ||
    returnOn(h?.a, d) ||
    returnOn(ls?.a, d) ||
    returnOn(limit?.funds?.[fundId.trim().toUpperCase()], d)
  );
}

/** Some return dated from `start` to `end` (inclusive) is withheld; for a long-short fund or single dates, from the start of that month. */
export function isAnyReturnHeld(fundId: string, start: string, end: string): boolean {
  const month = monthsBefore(start, 0);
  return (
    returnWithin(fundHolds(fundId)?.b, day(start), day(end)) ||
    returnWithin(longShortHolds(fundId)?.b, month, day(end)) ||
    returnWithin(returnDates(fundId), month, day(end))
  );
}

/** The return of the month ending on `teo` is withheld, in whole or for some of its days. */
function isMonthHeld(fundId: string, teo: string): boolean {
  const start = monthsBefore(teo, 0);
  return (
    isReturnHeld(fundId, teo) ||
    returnWithin(longShortHolds(fundId)?.b, start, day(teo)) ||
    returnWithin(returnDates(fundId), start, day(teo))
  );
}

/** Fund rankings that do not depend on returns or net weights. */
const UNAFFECTED_RANKS = new Set(["total_adj_mv", "n_holdings_active"]);

/** Drop a fund's ranks on figures whose window holds withheld returns. Ranks of other funds keep their number. */
export function withholdRanks<T extends { entity_id: string; metric: string; period_window: string; report_date: string }>(rows: T[]): T[] {
  return rows.filter((r) => {
    if (UNAFFECTED_RANKS.has(r.metric)) return true;
    const months = Number.parseInt(r.period_window, 10) || 1;
    const start = () => monthsBefore(r.report_date, months - 1);
    const onReturns = (RETURN_FIELDS as readonly string[]).includes(r.metric);
    if (onReturns && returnWithin(returnDates(r.entity_id), start(), day(r.report_date))) return false;
    const h = longShortHolds(r.entity_id);
    if (!h) return true;
    return !returnWithin(h.b, start(), day(r.report_date)) && !isNetWeightHeld(r.entity_id, r.report_date);
  });
}

export function isStyleYearHeld(slug: string, date: string): boolean {
  return holds().styles[slug.trim().toLowerCase()]?.includes(Number(date.slice(0, 4))) ?? false;
}

/** `date` (YYYY-MM-DD) moved back by whole months, to the first of that month. */
export function monthsBefore(date: string, months: number): string {
  const m = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 - months;
  return `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-01`;
}

const RETURN_FIELDS = [
  "portfolio_gross_return",
  "portfolio_market_return",
  "portfolio_sector_return",
  "portfolio_subsector_return",
  "portfolio_style_return",
  "portfolio_idiosyncratic_return",
  "identity_residual",
] as const;
const BOOK_FIELDS = ["weight_sum", "n_holdings_active", "effective_n", "top10_weight_sum"] as const;
const SERIES_FIELDS = [...RETURN_FIELDS, ...BOOK_FIELDS];
const NET_WEIGHT_FIELDS = BOOK_FIELDS.filter((f) => f !== "n_holdings_active");

function blank<T extends object>(row: T, fields: readonly string[] = SERIES_FIELDS): T {
  const out = { ...row } as Record<string, unknown>;
  for (const f of fields) if (f in out) out[f] = null;
  return out as T;
}

const hasFigures = (row: object, fields: readonly string[] = SERIES_FIELDS) => fields.some((f) => (row as Record<string, unknown>)[f] != null);

/** A withheld return of this fund also takes the figures on net weights with it: every hold except single dates. */
const takesNetWeights = (fundId: string, teo: string, monthly: boolean) =>
  returnOn(longShortHolds(fundId)?.b, day(teo)) || (monthly && returnWithin(longShortHolds(fundId)?.b, monthsBefore(teo, 0), day(teo)));

/** Some rows are withheld and none of the others has a return, so there is no return history to serve. */
export function isAllWithheld(rows: { teo: string; portfolio_gross_return: number | null; withheld?: true }[]): boolean {
  return rows.some((r) => r.withheld) && !rows.some((r) => !r.withheld && r.portfolio_gross_return != null);
}

/**
 * Null a fund's withheld rows and mark them `withheld: true`. A month with no return can still carry statistics of the
 * holdings, which follow the same dates; a row that had nothing at all is left as it is. `monthly`: each row stands for
 * a month, withheld when any day in it is. A long-short fund keeps its number of holdings; single withheld dates take
 * the returns only.
 */
export function withholdFundRows<T extends { teo: string; portfolio_gross_return: number | null; withheld?: true }>(
  fundId: string,
  rows: T[],
  monthly = true,
): T[] {
  if (!hasHeldHistory(fundId)) return rows;
  const held = monthly ? isMonthHeld : isReturnHeld;
  return rows.map((r) => {
    if (!held(fundId, r.teo)) return r;
    const fields = returnOn(fundHolds(fundId)?.b, day(r.teo))
      ? SERIES_FIELDS
      : takesNetWeights(fundId, r.teo, monthly)
        ? [...RETURN_FIELDS, ...NET_WEIGHT_FIELDS]
        : RETURN_FIELDS;
    if (!hasFigures(r, fields === RETURN_FIELDS ? RETURN_FIELDS : SERIES_FIELDS)) return r;
    return { ...blank(r, fields), withheld: true as const };
  });
}

/** Null the value-weighted block of a style box's withheld years and mark the row `mv_withheld: true`. */
export function withholdStyleRows<T extends { teo: string; mv: object | null; mv_withheld?: true }>(slug: string, rows: T[]): T[] {
  return rows.map((r) => (r.mv && isStyleYearHeld(slug, r.teo) ? { ...r, mv: blank(r.mv), mv_withheld: true as const } : r));
}

/**
 * Null what a `funds_latest` row takes from withheld history: the full-history figures always; the figures at the
 * report date, over the last 12 months or over the last 60 only when that window holds withheld history.
 */
export function withholdLatest<T extends FundLatestRow>(row: T): T {
  const id = row.bw_fund_id;
  if (!hasHeldHistory(id)) return row;
  const out = { ...row, variance_shares_full: null, fit_nav_correlation: null } as T;
  const recent = row.variance_shares_recent;
  if (recent?.window_start && isAnyReturnHeld(id, recent.window_start, recent.window_end ?? row.report_date)) {
    out.variance_shares_recent = null;
  }
  if (isAnyReturnHeld(id, monthsBefore(row.report_date, 60), row.report_date)) out.fit_erm3_multifactor_r2 = null;
  const bookHeld = isBookHeld(id, row.report_date);
  const returnHeld = isMonthHeld(id, row.report_date);
  if (!bookHeld && !returnOn(fundHolds(id)?.b, day(row.report_date))) {
    const netHeld = isNetWeightHeld(id, row.report_date) || takesNetWeights(id, row.report_date, true);
    return blank(out, [...(returnHeld ? RETURN_FIELDS : []), ...(netHeld ? NET_WEIGHT_FIELDS : [])]);
  }
  // The return ending on the book's own date was earned by the book before it.
  const blanked = blank(out, returnHeld ? SERIES_FIELDS : BOOK_FIELDS);
  return bookHeld ? { ...blanked, total_adj_mv: null, aum_erm3: null, coverage_in_erm3: null } : blanked;
}

/** Null the registry's summary of the latest holdings when those holdings are withheld. */
export function withholdRegistry<T extends FundRow>(fund: T): T {
  if (!isBookHeld(fund.bw_fund_id, fund.latest_report_date)) {
    return isNetWeightHeld(fund.bw_fund_id, fund.latest_report_date) ? { ...fund, latest_effective_n: null } : fund;
  }
  return { ...fund, latest_total_adj_mv: null, latest_n_holdings: null, latest_effective_n: null };
}

/** The return of a filer's quarter row is withheld: it runs from the day after the report date to the next quarter-end. */
const isFilerQuarterHeld = (filerId: string, teo: string) =>
  returnDates(filerId)?.some(([from, to]) => day(teo) < to && from < nextQuarterEnd(day(teo))) ?? false;

/** Null the returns of a filer's withheld quarter rows and mark them `withheld: true`; the holdings figures stay. */
export function withholdFilerRows<T extends { teo: string; withheld?: true }>(filerId: string, rows: T[]): T[] {
  if (!returnDates(filerId)) return rows;
  return rows.map((r) =>
    isFilerQuarterHeld(filerId, r.teo) && hasFigures(r, RETURN_FIELDS) ? { ...blank(r, RETURN_FIELDS), withheld: true as const } : r,
  );
}

/** Null the returns of a `filer_portfolios_latest` row when its quarter holds a withheld date. */
export function withholdFilerLatest<T extends { bw_filer_id: string; report_date: string }>(row: T): T {
  return isFilerQuarterHeld(row.bw_filer_id, row.report_date) ? blank(row, RETURN_FIELDS) : row;
}

/** Null a filer's withheld months, and the variance shares and latest-month components that rest on them. */
export function withholdFilerMonths<
  R extends { teo: string; portfolio_gross_return: number | null; withheld?: true },
  T extends { rows: R[]; store_end: string; variance_shares_full: unknown; variance_shares_recent: unknown; waterfall_latest_month: unknown },
>(filerId: string, dec: T): T {
  if (!returnDates(filerId)) return dec;
  const latest = dec.rows.filter((r) => r.portfolio_gross_return != null).at(-1);
  return {
    ...dec,
    rows: dec.rows.map((r) =>
      isMonthHeld(filerId, r.teo) && hasFigures(r, RETURN_FIELDS) ? { ...blank(r, RETURN_FIELDS), withheld: true as const } : r,
    ),
    variance_shares_full: null,
    // The recent shares cover the last 12 months of the store.
    variance_shares_recent: isAnyReturnHeld(filerId, monthsBefore(dec.store_end, 11), dec.store_end) ? null : dec.variance_shares_recent,
    waterfall_latest_month: latest && isMonthHeld(filerId, latest.teo) ? null : dec.waterfall_latest_month,
  };
}

/** Filer charts that show the filings, not returns. */
const FILER_HOLDINGS_CHARTS = new Set(["top_holdings_erm_stacked", "entity_header"]);

/** A filer chart built on returns reaches a withheld date. Without a date there is no way to tell, so it is not served. */
export function isFilerRenderHeld(slug: string, subjectId: string, resolvedAsOf: string): boolean {
  // Charts know a filer as BW-FILER-<cik> or BW-FILER-CIK<cik>; the list has the second form.
  const dates = returnDates(normalizeFilerId(subjectId.replace(/^BW-FILER-(?=\d)/i, "")) ?? subjectId);
  if (!dates || FILER_HOLDINGS_CHARTS.has(slug)) return false;
  if (!/^\d{4}-\d{2}-\d{2}/.test(resolvedAsOf)) return true;
  // A chart dated at a report date can show the quarter that follows it.
  return dates.some(([from]) => from < nextQuarterEnd(day(resolvedAsOf)));
}
