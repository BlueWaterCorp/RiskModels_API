/**
 * Exposure history feed (POST /api/portfolio/exposure/history).
 *
 * Turns a month-end panel slice into two long tables the SDK joins locally
 * with the client's dated holdings (docs/EXPOSURE_HISTORY_FEED.md):
 *   names: teo, ticker, symbol, sector_etf, subsector_etf, l1_mkt_beta, <panel vars>
 *   cov:   teo, etf_i, etf_j, cov   (upper triangle, i <= j)
 *
 * Every column is derived data. The allowlist below is the licence boundary:
 * no raw price, market cap or return series may ever appear (EODHD B(e),
 * lib/data-license.ts RAW_SERIES_KEYS).
 */

import { type TickerRefusal } from "@/lib/identity/ticker-policy";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import {
  EXPOSURE_PANEL_VARS,
  type DailyExposureHistory,
  type ExposurePanelSlice,
  type ExposurePanelVar,
} from "@/lib/dal/zarr-reader";
import { SERVED_HISTORY_START, servedProductForKey } from "@/lib/dal/served-history";
import { heldTickerWindows, type HeldTickerWindow } from "@/lib/identity/transition-positions";
const parquet = require("parquetjs-lite"); // eslint-disable-line

export const MARKET_ETF = "SPY";

export const NAME_COLUMNS = [
  "teo",
  "ticker",
  "symbol",
  "sector_etf",
  "subsector_etf",
  "l1_mkt_beta",
  ...EXPOSURE_PANEL_VARS,
] as const;

export const COV_COLUMNS = ["teo", "etf_i", "etf_j", "cov"] as const;

/**
 * Earliest date each delivered model column is served from
 * (lib/dal/served-history.ts): hedge ratios and l1_mkt_beta 2010-12-08,
 * explained-risk / residual shares and stock_var 2011-12-07, lstar_level
 * 2013-01-01. Values dated earlier are withheld (null), never served.
 */
export const EXPOSURE_FIELD_START: Readonly<Record<ExposurePanelVar | "l1_mkt_beta", string>> = (() => {
  const latest = Object.values(SERVED_HISTORY_START).reduce((a, b) => (b > a ? b : a));
  const out = {} as Record<ExposurePanelVar | "l1_mkt_beta", string>;
  for (const v of EXPOSURE_PANEL_VARS) {
    const p = servedProductForKey(v);
    // An unmapped column takes the latest floor rather than none.
    out[v] = p ? SERVED_HISTORY_START[p] : latest;
  }
  out.l1_mkt_beta = out.l1_mkt_hr; // derived from l1_mkt_hr
  return out;
})();

/** First date any row is served (the earliest column floor). Requests that start earlier are clamped here. */
export const EXPOSURE_HISTORY_START: string = Object.values(EXPOSURE_FIELD_START).reduce((a, b) => (b < a ? b : a));

/**
 * Withhold every value dated before its column's served start, in place
 * (null in month-end slices, NaN in daily typed arrays). Rows left with no
 * value are then skipped by the table builders.
 */
export function maskBeforeServedStart(
  teos: readonly string[],
  bySymbol: Map<string, Partial<Record<ExposurePanelVar, Array<number | null> | Float32Array>>>,
): void {
  const cut = {} as Record<ExposurePanelVar, number>;
  for (const v of EXPOSURE_PANEL_VARS) {
    const floor = EXPOSURE_FIELD_START[v];
    let k = 0;
    while (k < teos.length && teos[k]! < floor) k++;
    cut[v] = k;
  }
  for (const cols of bySymbol.values()) {
    for (const v of EXPOSURE_PANEL_VARS) {
      const c = cols[v];
      const k = cut[v];
      if (!c || k === 0) continue;
      if (c instanceof Float32Array) c.fill(NaN, 0, k);
      else c.fill(null, 0, k);
    }
  }
}

export interface ServedStartWarning {
  code: "before_served_history";
  /** First date these columns are served. */
  available_from: string;
  columns: string[];
  message: string;
}

/**
 * Warnings for a requested start that precedes served history, one per column
 * floor later than the start (ascending). Empty when the start is absent or on
 * or after every column's floor.
 */
export function servedStartWarnings(requestedStart: string | undefined): ServedStartWarning[] {
  if (!requestedStart) return [];
  const byFloor = new Map<string, string[]>();
  for (const [col, floor] of Object.entries(EXPOSURE_FIELD_START)) {
    if (floor > requestedStart) (byFloor.get(floor) ?? byFloor.set(floor, []).get(floor)!).push(col);
  }
  return [...byFloor.keys()].sort().map((floor) => {
    const columns = byFloor.get(floor)!;
    const message =
      floor === EXPOSURE_HISTORY_START
        ? `start ${requestedStart} precedes served model history: no rows before ${floor}.`
        : `${columns.join(", ")} served from ${floor}; null before.`;
    return { code: "before_served_history", available_from: floor, columns, message };
  });
}

const STRING_COLUMNS = new Set(["teo", "ticker", "symbol", "sector_etf", "subsector_etf", "etf_i", "etf_j"]);

export interface HistoryName {
  symbol: string;
  /** Requested ticker(s) that resolved to this symbol; the first is used in rows. */
  tickers: string[];
  sector_etf: string | null;
  subsector_etf: string | null;
}

export interface HistoryTables {
  names: Array<Record<string, string | number | null>>;
  cov: Array<Record<string, string | number | null>>;
  /** Symbols with at least one row in range. */
  delivered: string[];
  /** Symbols in the request with no model rows in range. */
  noData: string[];
  /** ETFs in the covariance table. */
  covEtfs: string[];
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function buildHistoryTables(
  slice: ExposurePanelSlice,
  names: HistoryName[],
  directEtfs: string[],
): HistoryTables {
  const rows: HistoryTables["names"] = [];
  const delivered: string[] = [];
  const noData: string[] = [];

  for (const n of names) {
    const cols = slice.bySymbol.get(n.symbol);
    let any = false;
    if (cols) {
      for (let t = 0; t < slice.teos.length; t++) {
        if (!EXPOSURE_PANEL_VARS.some((v) => finite(cols[v]?.[t]))) continue;
        any = true;
        const hr = cols.l1_mkt_hr?.[t];
        const row: Record<string, string | number | null> = {
          teo: slice.teos[t]!,
          ticker: n.tickers[0] ?? n.symbol,
          symbol: n.symbol,
          sector_etf: n.sector_etf,
          subsector_etf: n.subsector_etf,
          // L1 has one factor (SPY), so the L1 hedge ratio is exactly -beta.
          l1_mkt_beta: finite(hr) ? (hr === 0 ? 0 : -hr) : null,
        };
        for (const v of EXPOSURE_PANEL_VARS) row[v] = cols[v]?.[t] ?? null;
        rows.push(row);
      }
    }
    (any ? delivered : noData).push(n.symbol);
  }

  // Covariance universe: SPY, every delivered name's sector/subsector ETF, and
  // ETFs held directly — only those present in the panel.
  const deliveredSet = new Set(delivered);
  const wanted = new Set<string>([MARKET_ETF, ...directEtfs]);
  for (const n of names) {
    if (!deliveredSet.has(n.symbol)) continue;
    if (n.sector_etf) wanted.add(n.sector_etf);
    if (n.subsector_etf) wanted.add(n.subsector_etf);
  }
  const idx = slice.etfs
    .map((e, i) => [e, i] as const)
    .filter(([e]) => wanted.has(e));
  const k = slice.etfs.length;
  const cov: HistoryTables["cov"] = [];
  for (let t = 0; t < slice.teos.length; t++) {
    const m = slice.cov[t]!;
    for (let a = 0; a < idx.length; a++) {
      for (let b = a; b < idx.length; b++) {
        const x = m[idx[a]![1] * k + idx[b]![1]]!;
        if (!Number.isFinite(x)) continue;
        cov.push({ teo: slice.teos[t]!, etf_i: idx[a]![0], etf_j: idx[b]![0], cov: x });
      }
    }
  }

  return { names: rows, cov, delivered, noData, covEtfs: idx.map(([e]) => e) };
}

/** Symbols with at least one finite daily value (delivered) and those without. */
export function dailyCoverage(daily: DailyExposureHistory, names: HistoryName[]) {
  const delivered: string[] = [];
  const noData: string[] = [];
  for (const n of names) {
    const cols = daily.bySymbol.get(n.symbol);
    const any =
      cols &&
      EXPOSURE_PANEL_VARS.some((v) => {
        const c = cols[v];
        if (!c) return false;
        for (let t = 0; t < c.length; t++) if (Number.isFinite(c[t])) return true;
        return false;
      });
    (any ? delivered : noData).push(n.symbol);
  }
  return { delivered, noData };
}

/** Calendar years present in the daily axis. */
export function dailyYears(daily: DailyExposureHistory): string[] {
  return [...new Set(daily.teos.map((d) => d.slice(0, 4)))];
}

/**
 * Daily rows for one calendar year (same columns as the month-end feed). Built
 * a year at a time so a 1000-name, 20-year request never holds every row.
 */
export function buildDailyNameRows(
  daily: DailyExposureHistory,
  names: HistoryName[],
  year: string,
): HistoryTables["names"] {
  const rows: HistoryTables["names"] = [];
  const idx: number[] = [];
  for (let t = 0; t < daily.teos.length; t++) if (daily.teos[t]!.startsWith(year)) idx.push(t);
  for (const n of names) {
    const cols = daily.bySymbol.get(n.symbol);
    if (!cols) continue;
    for (const t of idx) {
      if (!EXPOSURE_PANEL_VARS.some((v) => Number.isFinite(cols[v]?.[t] ?? NaN))) continue;
      const hr = cols.l1_mkt_hr?.[t];
      const row: Record<string, string | number | null> = {
        teo: daily.teos[t]!,
        ticker: n.tickers[0] ?? n.symbol,
        symbol: n.symbol,
        sector_etf: n.sector_etf,
        subsector_etf: n.subsector_etf,
        l1_mkt_beta: finite(hr) ? (hr === 0 ? 0 : -hr) : null,
      };
      for (const v of EXPOSURE_PANEL_VARS) {
        const x = cols[v]?.[t];
        row[v] = finite(x) ? x : null;
      }
      rows.push(row);
    }
  }
  return rows;
}

/**
 * Parquet with a fixed schema: strings UTF8, numbers FLOAT (the panel is
 * float32, so nothing is lost), every column GZIP-compressed.
 */
export async function toParquet(
  rows: Array<Record<string, string | number | null>>,
  columns: readonly string[],
): Promise<Buffer> {
  const schema = new parquet.ParquetSchema(
    Object.fromEntries(
      columns.map((c) => [
        c,
        { type: STRING_COLUMNS.has(c) ? "UTF8" : "FLOAT", optional: true, compression: "GZIP" },
      ]),
    ),
  );
  const tmp = path.join(os.tmpdir(), `exposure-history-${randomUUID()}.parquet`);
  try {
    const writer = await parquet.ParquetWriter.openFile(schema, tmp, { rowGroupSize: 50_000 });
    for (const r of rows) {
      const clean: Record<string, string | number | null> = {};
      for (const c of columns) clean[c] = r[c] ?? null;
      await writer.appendRow(clean);
    }
    await writer.close();
    return fs.readFileSync(tmp);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Resolve requested tickers into modelled names (netted by symbol), ETFs held, and drops.
 * `windowTargets`: tickers that point-in-time ticker windows price past holdings under
 * (heldTickerWindows, e.g. SPCK for SPCX held before 2026-04-07); delivered alongside the
 * submitted tickers so the SDK can join them, and listed in `targets`.
 */
export async function resolveHistoryNames(
  tickers: string[],
  resolve: (t: string[], refusals: Map<string, TickerRefusal>) => Promise<Map<string, { symbol: string; ticker: string; asset_type: string | null; sector_etf: string | null; subsector_etf: string | null; resolution_degraded?: boolean }>>,
  windowTargets: string[] = [],
): Promise<{ names: HistoryName[]; directEtfs: string[]; dropped: Array<{ ticker: string; reason: string; refusal?: TickerRefusal }>; targets: string[] }> {
  const submitted = [...new Set(tickers.map((t) => t.toUpperCase()))];
  const targets = [...new Set(windowTargets.map((t) => t.toUpperCase()))].filter((t) => !submitted.includes(t));
  const upper = [...submitted, ...targets];
  const refusals = new Map<string, TickerRefusal>();
  const registry = await resolve(upper, refusals);
  const dropped: Array<{ ticker: string; reason: string; refusal?: TickerRefusal }> = [];
  const bySymbol = new Map<string, HistoryName>();
  const directEtfs: string[] = [];
  for (const t of upper) {
    const row = registry.get(t);
    const refusal = refusals.get(t);
    if (!row || refusal || row.resolution_degraded) {
      dropped.push({
        ticker: t,
        reason: refusal?.code ?? (row?.resolution_degraded ? "resolution_degraded" : targets.includes(t) ? "window_target_not_found" : "symbol_not_found"),
        ...(refusal ? { refusal } : {}),
      });
      continue;
    }
    if ((row.asset_type ?? "").toLowerCase() === "etf") {
      if (!directEtfs.includes(row.ticker.toUpperCase())) directEtfs.push(row.ticker.toUpperCase());
      continue;
    }
    const cur = bySymbol.get(row.symbol) ?? {
      symbol: row.symbol,
      tickers: [],
      sector_etf: row.sector_etf ?? null,
      subsector_etf: row.subsector_etf ?? null,
    };
    cur.tickers.push(t);
    bySymbol.set(row.symbol, cur);
  }
  return { names: [...bySymbol.values()], directEtfs, dropped, targets };
}

export const TICKER_RESOLUTION_NOTE =
  "Point in time by holding date for tickers in reviewed corporate-action events (ticker_windows); other tickers resolve through the current registry.";

/**
 * ERM3-73: dated ticker windows for the submitted tickers (lib/identity/transition-positions.ts
 * heldTickerWindows, as of today), and the tickers they price past holdings under that the feed
 * must also deliver.
 */
export async function historyTickerWindows(
  tickers: string[],
  asOf: string = new Date().toISOString().slice(0, 10),
): Promise<{ windows: HeldTickerWindow[]; targets: string[]; unavailable: boolean }> {
  let windows: HeldTickerWindow[];
  try {
    windows = await heldTickerWindows(tickers, { asOf });
  } catch (err) {
    // Fail open: the reviewed events are an overlay. Without them the feed resolves through today's
    // registry, as before ERM3-73, and says so. loadEvents caches only successful reads.
    console.error("[exposure-history] point-in-time ticker windows unavailable:", err);
    return { windows: [], targets: [], unavailable: true };
  }
  const targets = [...new Set(windows.flatMap((w) => (w.priced_as && w.priced_as !== w.ticker ? [w.priced_as] : [])))];
  return { windows, targets, unavailable: false };
}

export const TICKER_WINDOWS_UNAVAILABLE_NOTE =
  "Point-in-time ticker windows were unavailable for this call: every ticker resolved through today's registry and ticker_windows is empty.";
