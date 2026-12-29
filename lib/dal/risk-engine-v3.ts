/**
 * ERM3 V3 Risk Engine DAL — pure-Zarr history, Supabase relational + `_latest`
 *
 * As of the security_history → Zarr SSOT cutover, all historical time series
 * (daily metrics, hedge weights, returns decomposition, rankings) come from
 * consolidated Zarr stores on GCS via `lib/dal/zarr-reader.ts`. Supabase is
 * retained only for:
 *   - `symbols` (identity registry)
 *   - `security_history_latest` (pipeline-maintained wide latest row)
 *   - `trading_calendar`, `macro_factors`, billing tables
 *
 * The `security_history` table has been removed; any new code that tries to
 * query it will fail the guard test at `tests/security-history-guard.test.ts`.
 *
 * See: docs/supabase/V3_DATA_CONTRACT.md (relational tables) and
 *      `lib/dal/zarr-metric-registry.ts` (metric_key → Zarr variable mapping).
 */

import { createAdminClient } from "@/lib/supabase/admin";
import {
  projectionRefusal, sameCompany, wrongRegistryLabel, type TickerRefusal,
} from "@/lib/identity/ticker-policy";
import { resolveTicker, type TickerResolution } from "@/lib/ticker-aliases";
import type { ResolvedVia } from "@/lib/dal/resolution-disclosure";
import {
  isEtfStoreSymbol,
  readHistorySlice,
  readLatestRankSnapshot,
  readRankingsCrossSection,
  readSymbolRankSnapshot,
} from "@/lib/dal/zarr-reader";
import { getRiskMetadata } from "@/lib/dal/risk-metadata";
import { isSupersededByActiveRename } from "@/lib/dal/etf-renames";
import {
  findMostRecentHolders,
  type ExtraHolderCandidate,
  type SecurityMasterHolderRow,
  type TickerHolder,
} from "@/lib/dal/ticker-holder";
import {
  getZarrSpec,
  isRankingMetricKey,
  ZARR_UNSUPPORTED_DAILY_KEYS,
} from "@/lib/dal/zarr-metric-registry";

/** Calendar lookback for Zarr-backed `fetchLatestMetrics` (avoids scanning full teo axis). */
const ZARR_LATEST_METRICS_LOOKBACK_DAYS = 400;
/** A `security_history_latest` row older than the data date by more than this many days is checked against Zarr. */
const LATEST_ROW_STALE_AFTER_DAYS = 7;

// V3 Metric Dictionary (ground truth from V3_DATA_CONTRACT.md)
export type V3MetricKey =
  | "returns_gross"
  | "vol_23d"
  | "price_close"
  | "market_cap"
  | "stock_var"
  | "l1_mkt_hr"
  | "l1_mkt_er"
  | "l1_res_er"
  | "l1_cfr"
  | "l1_fr"
  | "l1_rr"
  | "l2_mkt_hr"
  | "l2_sec_hr"
  | "l2_mkt_er"
  | "l2_sec_er"
  | "l2_res_er"
  | "l2_cfr"
  | "l2_fr"
  | "l2_rr"
  | "l3_mkt_hr"
  | "l3_sec_hr"
  | "l3_sub_hr"
  | "l3_mkt_er"
  | "l3_sec_er"
  | "l3_sub_er"
  | "l3_res_er"
  | "l3_cfr"
  | "l3_fr"
  | "l3_rr"
  | "lstar_rr"
  | "lstar_level"
  | "stock_specific_rr_l3"
  | "stock_specific_rr_lstar"
  | "style_er"
  | "stock_specific_er"
  | "style_er_l3"
  | "stock_specific_er_l3"
  | "stock_specific_sharpe_36m"
  | "stock_specific_sharpe_se_36m"
  | "stock_specific_psr_36m"
  | "stock_specific_mintrl_36m"
  | "stock_specific_n_36m"
  | "stock_specific_sharpe_se_iid_36m"
  | "stock_specific_psr_iid_36m"
  | "stock_specific_lrv_ratio_36m"
  | "stock_specific_tail_flag_36m"
  | "l1_mkt_beta"
  | "l2_sec_beta"
  | "l3_sub_beta"
  | "size_beta"
  | "value_beta";

/**
 * Sector/subsector HR in `security_history_latest` may be 0 or null while Zarr (ERM3 SSOT)
 * has the real L2/L3 hedge legs. `fetchLatestMetricsWithFallback` overlays Zarr for these
 * keys when the latest row is missing or zero.
 */
const HEDGE_RATIO_ZARR_OVERLAY_KEYS = new Set<V3MetricKey>([
  "l2_sec_hr",
  "l3_sec_hr",
  "l3_sub_hr",
]);

/** Lstar fields may be absent from `security_history_latest` until ERM3 sync backfill. */
const LSTAR_ZARR_OVERLAY_KEYS = new Set<V3MetricKey>(["lstar_rr", "lstar_level"]);

/**
 * stock_specific skill scalars served straight from the hedge zarr (no Supabase column).
 * Without an overlay these would only populate when another overlay key happens to force a
 * zarr read; listing them here makes the zarr read fire whenever the latest row lacks them.
 * The v4 style/stock_specific explained-variance scalars belong here for the same reason —
 * omitting them left legacy /decompose (whose key list has no other overlay key) serving
 * them permanently null even after the hedge zarr landed on GCS.
 */
const STOCK_SPECIFIC_ZARR_OVERLAY_KEYS = new Set<V3MetricKey>([
  "stock_specific_sharpe_36m",
  // Phase 1 skill inference. Listed here for the reason the comment above
  // gives: without it the zarr read never fires for a latest row that lacks
  // them, and they would serve permanently null even after the store carries
  // them — exactly the bug that hit the v4 explained-variance scalars.
  "stock_specific_sharpe_se_36m",
  "stock_specific_psr_36m",
  "stock_specific_mintrl_36m",
  "stock_specific_n_36m",
  "stock_specific_sharpe_se_iid_36m",
  "stock_specific_psr_iid_36m",
  "stock_specific_lrv_ratio_36m",
  "stock_specific_tail_flag_36m",
  "style_er",
  "stock_specific_er",
  "style_er_l3",
  "stock_specific_er_l3",
]);

export type V3Periodicity = "daily" | "monthly";

// V3 Row shape from security_history
export interface SecurityHistoryRow {
  symbol: string;
  teo: string;
  periodicity: V3Periodicity;
  metric_key: V3MetricKey;
  metric_value: number | null;
}

// Symbol registry row from public.symbols
export interface SymbolRegistryRow {
  symbol: string;
  ticker: string;
  name: string | null;
  asset_type: string | null;
  sector_etf: string | null;
  subsector_etf: string | null;
  is_adr: boolean | null;
  /**
   * False when this row answers a request for a different share class — the
   * numbers belong to a sibling (GOOG's series answering GOOGL). See G.35:
   * resolution used to relabel the row with the requested ticker, leaving no
   * way for a caller to tell the substitution had happened.
   */
  is_modelled_class: boolean;
  /** Ticker whose series these numbers are, when it differs from `ticker`. */
  modelled_ticker: string | null;
  /** Share class requested, when a projection applied. */
  share_class: string | null;
  /** Share class actually modelled, when a projection applied. */
  modelled_share_class: string | null;
  /**
   * `most_recent_holder`: set only when no live `symbols` row held the ticker
   * and the most-recent-holder pass (lib/dal/ticker-holder) chose and built
   * the answer.
   * `share_class_sibling` (ERM3-88): the requested class has no registry row
   * and a sibling class of the same company answers it (GOOGL → GOOG). Risk,
   * hedges and returns are the sibling's; its price fields must not be
   * presented as the requested class's own (routes withhold them).
   * Absent on ordinary resolutions and on answers kept from before.
   */
  resolved_via?: ResolvedVia;
  /** Internal, never served: the sibling class that answers is itself flagged delisted in the registry. */
  sibling_delisted?: true;
  /**
   * One definition everywhere: true when the answering security is closed in
   * security_master or flagged delisted in the registry (`symbols`); false
   * when the pass found it open; absent when neither source was consulted.
   */
  delisted?: boolean;
  /**
   * True when security_master shows a different security holding the ticker
   * today that the API cannot serve (no registry row under the ticker, no
   * ds_daily history), so the answer is still the previous holder's. FB:
   * META is answered while a ProShares ETF holds FB.
   */
  ticker_reassigned?: boolean;
  /** With `ticker_reassigned`: the security holding the ticker today. */
  current_holder?: { symbol: string; name: string | null };
  /**
   * True when the most-recent-holder pass could not read its evidence
   * (security_master or registry outage) and main's answer was returned
   * unchecked; the next successful pass may answer a different security.
   */
  resolution_degraded?: boolean;
}

// Fetch options
export interface FetchHistoryOptions {
  periodicity?: V3Periodicity;
  startDate?: string;
  endDate?: string;
  orderBy?: "asc" | "desc";
}

/** Which store served `fetchHistoryWithSource` (for `_metadata.data_source`). */
export type HistoryDataSource = "zarr" | "supabase";

// Pivoted result for convenience (wide format)
export interface PivotedHistoryRow {
  teo: string;
  [key: string]: number | string | null;
}

// Latest summary row from security_history_latest (pipeline-maintained)
export interface LatestSummaryRow {
  symbol: string;
  periodicity: string;
  teo: string;
  returns_gross: number | null;
  vol_23d: number | null;
  price_close: number | null;
  market_cap: number | null;
  l1_mkt_hr: number | null;
  l1_mkt_er: number | null;
  l1_res_er: number | null;
  l1_cfr?: number | null;
  l1_fr?: number | null;
  l1_rr?: number | null;
  l2_mkt_hr: number | null;
  l2_sec_hr: number | null;
  l2_mkt_er: number | null;
  l2_sec_er: number | null;
  l2_res_er: number | null;
  l2_cfr?: number | null;
  l2_fr?: number | null;
  l2_rr?: number | null;
  l3_mkt_hr: number | null;
  l3_sec_hr: number | null;
  l3_sub_hr: number | null;
  l3_mkt_er: number | null;
  l3_sec_er: number | null;
  l3_sub_er: number | null;
  l3_res_er: number | null;
  l3_cfr?: number | null;
  l3_fr?: number | null;
  l3_rr?: number | null;
  // Lstar-dispatched residual + level pick (Supabase migration
  // 20260527120000_security_history_latest_lstar.sql). lstar_level is stored
  // as DOUBLE PRECISION in Supabase to match the table type; sync layer
  // already maps the uint8 sentinel 0 → NULL so callers see 1/2/3 or null.
  lstar_rr?: number | null;
  lstar_level?: number | null;
  stock_var: number | null;
  // Hierarchical regression betas (one per level — see OPENAPI_SPEC.yaml MetricsV3)
  l1_mkt_beta?: number | null;
  l2_sec_beta?: number | null;
  l3_sub_beta?: number | null;
  // Per-stock style loadings from the end-of-cascade stock_specific strip (lstar basis):
  // SMB (size_beta) / HML (value_beta) → v4 style.exposures.{size,value}.beta.
  size_beta?: number | null;
  value_beta?: number | null;
  updated_at: string | null;
}

export interface RankingResult {
  metric: string;
  cohort: string;
  window: string;
  rank_ordinal: number | null;
  cohort_size: number | null;
  rank_percentile: number | null;
}

/** V3 ranking constants */
export const RANKING_WINDOWS = ["1d", "21d", "63d", "252d"] as const;
export const RANKING_COHORTS = ["universe", "sector", "subsector"] as const;
export const RANKING_METRICS = [
  "mkt_cap",
  "gross_return",
  "sector_residual",
  "subsector_residual",
  "er_l1",
  "er_l2",
  "er_l3",
  // 36m Sharpe of the stock_specific (L*) skill residual → v4 stock_specific.rank_percentile.
  // Ranked under the universe cohort, window-independent (canonical '1d' only) in ERM3.
  "stock_specific_lstar",
] as const;

// C.13: the hardcoded TICKER_ALIASES map that used to live here (GOOGL↔GOOG,
// bidirectional) is gone. Share-class projections and notation aliases both
// come from the single `resolveTicker` seam in `lib/ticker-aliases.ts`, which
// reads the `class_projections_current` mirror — the same resolution the
// symbols endpoints use, so this DAL can never disagree with them. The old
// GOOG → GOOGL direction (answering a modelled-class request with the
// non-modelled sibling) is deliberately not reproduced: the seam only projects
// requested → modelled.

/** Alias types in security_aliases that represent a ticker symbol. */
const TICKER_ALIAS_TYPES = ["TICKER", "EODHD_TICKER", "FINRA_TICKER"] as const;

/**
 * Historical-ticker recall (C.1' — FB→META): consult `public.security_aliases`
 * for the canonical `bw_sym_id` behind a possibly-renamed ticker. Returns
 * the canonical id (e.g. `BW-BBG000MM2P62` for FB) or null.
 *
 * Picks the highest-confidence active alias first. "Active" means
 * `valid_to IS NULL` (still current) or, if all are closed, the most recent
 * close date. This biases toward the most recent identity for the same
 * ticker string while still returning a hit when the ticker is fully retired.
 */
async function resolveAliasToCanonicalSymbol(
  upper: string,
  status: { failed: boolean } = { failed: false },
): Promise<{ bw_sym_id: string; valid_to: string | null } | null> {
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("security_aliases")
      .select("bw_sym_id, alias_type, valid_from, valid_to, confidence_score")
      .eq("alias_value", upper)
      .in("alias_type", TICKER_ALIAS_TYPES as unknown as string[])
      // Total order shared with resolveAliasesToCanonicalSymbols: open first,
      // then latest valid_to, then highest confidence (null = highest, as
      // Postgres DESC sorts NULLS FIRST), then lowest bw_sym_id.
      .order("valid_to", { ascending: false, nullsFirst: true })
      .order("confidence_score", { ascending: false, nullsFirst: true })
      .order("bw_sym_id", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) {
      console.error(`[V3 DAL] Error querying security_aliases for ${upper}:`, error);
      status.failed = true;
      return null;
    }
    const hit = data as { bw_sym_id?: string; valid_to?: string | null } | null;
    return hit?.bw_sym_id ? { bw_sym_id: hit.bw_sym_id, valid_to: hit.valid_to ?? null } : null;
  } catch (error) {
    console.error(`[V3 DAL] Error querying security_aliases for ${upper}:`, error);
    status.failed = true;
    return null;
  }
}

/**
 * Batch variant — one round-trip resolves many missing tickers via
 * security_aliases. Returns Map<requestedTicker, bw_sym_id>.
 */
async function resolveAliasesToCanonicalSymbols(
  uppers: string[],
  status: { failed: boolean; failedTickers?: Set<string> } = { failed: false },
): Promise<Map<string, { bw_sym_id: string; valid_to: string | null }>> {
  const failOne = (u: string) => {
    status.failed = true;
    (status.failedTickers ??= new Set()).add(u);
  };
  // Single-ticker fallback (same pick as resolveSymbolByTicker); a ticker
  // whose own query fails is reported alone.
  const perTicker = async (out: Map<string, { bw_sym_id: string; valid_to: string | null }>) => {
    for (const u of uppers) {
      const one = { failed: false };
      const hit = await resolveAliasToCanonicalSymbol(u, one);
      if (one.failed) failOne(u);
      if (hit) out.set(u, hit);
    }
  };
  const out = new Map<string, { bw_sym_id: string; valid_to: string | null }>();
  if (uppers.length === 0) return out;
  try {
    const admin = createAdminClient();
    const { data, error, count } = await admin
      .from("security_aliases")
      .select("bw_sym_id, alias_type, alias_value, valid_to, confidence_score", { count: "exact" })
      .in("alias_value", uppers)
      .in("alias_type", TICKER_ALIAS_TYPES as unknown as string[]);
    if (error || typeof count !== "number" || (data ?? []).length < count) {
      // Fall back to the single-ticker query (same pick as resolveSymbolByTicker);
      // a ticker whose own query fails marks the whole status failed.
      console.error("[V3 DAL] Batch security_aliases read failed or short:", error ?? count);
      await perTicker(out);
      return out;
    }
    type Row = {
      bw_sym_id: string;
      alias_type: string;
      alias_value: string;
      valid_to: string | null;
      confidence_score: number | null;
    };
    const candidates = new Map<string, Row>();
    for (const r of (data ?? []) as Row[]) {
      const key = r.alias_value;
      const existing = candidates.get(key);
      if (!existing) {
        candidates.set(key, r);
        continue;
      }
      // Prefer current alias (valid_to null), then later valid_to, then higher confidence.
      const aActive = existing.valid_to === null ? 1 : 0; // allow-default: score - active rows outrank inactive rows
      const bActive = r.valid_to === null ? 1 : 0; // allow-default: score - active rows outrank inactive rows
      if (bActive !== aActive) {
        if (bActive > aActive) candidates.set(key, r);
        continue;
      }
      const aTo = existing.valid_to ?? "";
      const bTo = r.valid_to ?? "";
      if (bTo > aTo) {
        candidates.set(key, r);
        continue;
      }
      if (bTo !== aTo) continue;
      // Same order as the single query: null confidence first, then higher,
      // then lowest bw_sym_id.
      const aConf = existing.confidence_score ?? Number.POSITIVE_INFINITY;
      const bConf = r.confidence_score ?? Number.POSITIVE_INFINITY;
      if (bConf > aConf || (bConf === aConf && r.bw_sym_id < existing.bw_sym_id)) {
        candidates.set(key, r);
      }
    }
    for (const [k, v] of candidates) out.set(k, { bw_sym_id: v.bw_sym_id, valid_to: v.valid_to ?? null });
    return out;
  } catch (error) {
    console.error("[V3 DAL] Error batch querying security_aliases:", error);
    out.clear();
    await perTicker(out);
    return out;
  }
}

/**
 * True when the ERM3 sync has flagged this `symbols` row as a closed /
 * delisted identity (`metadata.is_delisted`). The sync never prunes, so a
 * recycled ticker leaves the dead holder in the table beside the live one.
 */
export function isDeadSymbolRow(row: Record<string, unknown> | null | undefined): boolean {
  const metadata = (row?.metadata as Record<string, unknown> | undefined) ?? {};
  // A fund's old published row after a coordinated rename (ERM3-68) is retired, not delisted: dead only while
  // that rename's flag is on, so the old ticker resolves through the alias to the fund's live row.
  return metadata.is_delisted === true || isSupersededByActiveRename(metadata);
}

/**
 * Deterministic pick among rows sharing one display ticker: a live identity
 * beats a dead one, then the lowest bw_sym_id. Until 2026-09-08 the pick was
 * lowest bw_sym_id alone, which for APC chose the 2019 Anadarko row
 * (`BW-US0325111070`, closed) over the live ARKO row (`BW-US04124A1007#1`)
 * and turned a covered name into a 404.
 */
export function pickLiveRow<T extends Record<string, unknown>>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => {
    const da = isDeadSymbolRow(a) ? 1 : 0;
    const db = isDeadSymbolRow(b) ? 1 : 0;
    if (da !== db) return da - db;
    return String(a.symbol).localeCompare(String(b.symbol));
  });
  return sorted[0];
}

/**
 * Coordinated rename (ERM3-68): the registry row among `rows` that ERM3 stamped superseded by a rename active here
 * (lowest bw_sym_id first), or null. Its `metadata.superseded_by` names the fund's live row under the new ticker.
 */
function supersededByActiveRenameRow(rows: Record<string, unknown>[]): Record<string, unknown> | null {
  const hits = rows
    .filter((r) => isSupersededByActiveRename(r.metadata as Record<string, unknown> | undefined))
    .sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)));
  return hits[0] ?? null;
}

function supersededById(row: Record<string, unknown>): string {
  return String((row.metadata as Record<string, unknown>).superseded_by);
}

/**
 * The answer for an old ticker whose registry row was superseded by an active rename: the superseded_by row, live,
 * labelled with the requested ticker and disclosing the ticker it is modelled under (SPLG -> SPYM). Null when the
 * target row is missing or dead, so resolution continues exactly as before.
 */
function renamedTargetAnswer(
  requested: string,
  target: Record<string, unknown> | null | undefined,
): SymbolRegistryRow | null {
  if (!target || isDeadSymbolRow(target)) return null;
  const row = normalizeSymbolRow(target);
  if (!row) return null;
  return {
    ...row,
    ticker: requested,
    modelled_ticker: row.ticker.toUpperCase() !== requested ? row.ticker : null,
  };
}

/**
 * Normalize symbol row: fall back to metadata JSONB for name/sector_etf when top-level columns are null.
 */
function normalizeSymbolRow(row: Record<string, unknown> | null): SymbolRegistryRow | null {
  if (!row) return null;
  const metadata = (row.metadata as Record<string, unknown>) ?? {};
  return {
    symbol: row.symbol as string,
    ticker: row.ticker as string,
    name: (row.name as string | null) ?? (metadata.company_name as string | null) ?? null,
    asset_type: row.asset_type as string | null,
    sector_etf: (row.sector_etf as string | null) ?? (metadata.sector_etf as string | null) ?? null,
    subsector_etf: row.subsector_etf as string | null,
    is_adr: row.is_adr as boolean | null,
    // A row fetched by its own ticker is its own modelled class. The alias
    // fallback in resolveSymbolByTicker overrides these when it substitutes.
    is_modelled_class: true,
    modelled_ticker: null,
    share_class: null,
    modelled_share_class: null,
  };
}

const SYMBOL_ROW_COLUMNS =
  "symbol, ticker, name, asset_type, sector_etf, subsector_etf, is_adr, metadata";

/** security_master asset_type ("EQUITY", "ETF") → symbols vocabulary ("stock", "etf"). */
function assetTypeFromSecurityMaster(raw: string | null): string | null {
  if (!raw) return null;
  const t = raw.trim().toUpperCase();
  if (t === "ETF") return "etf";
  if (t === "EQUITY" || t === "COMMON" || t === "STOCK") return "stock";
  return null;
}

/** First subsector ETF from security_master's JSON-array text column. */
function firstSubsectorEtf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string") return parsed[0];
  } catch {
    // not JSON — treat as a bare ticker
  }
  return /^[A-Z0-9.-]+$/i.test(raw.trim()) ? raw.trim().toUpperCase() : null;
}

function registryRowFromSecurityMaster(
  bwSymId: string,
  requestedTicker: string,
  sm: SecurityMasterHolderRow | null,
  discloseSmTicker = true,
): SymbolRegistryRow {
  const smTicker = discloseSmTicker ? (sm?.ticker ?? "").trim().toUpperCase() : "";
  return {
    symbol: bwSymId,
    ticker: requestedTicker,
    name: sm?.company_name ?? null,
    // Unknown stays null (not "stock"): the caller must not assume equity.
    asset_type: assetTypeFromSecurityMaster(sm?.asset_type ?? null),
    sector_etf: sm?.sector_etf ?? null,
    subsector_etf: firstSubsectorEtf(sm?.subsector_etfs ?? null),
    is_adr: sm?.is_adr ?? null,
    is_modelled_class: true,
    // security_master's own ticker for the id when it differs from the
    // request (BBQDH7 answers BBBY while security_master still says BYON).
    modelled_ticker: smTicker && smTicker !== requestedTicker.toUpperCase() ? smTicker : null,
    share_class: null,
    modelled_share_class: null,
  };
}

const MOST_RECENT_HOLDER = "most_recent_holder" as const;
const SHARE_CLASS_SIBLING = "share_class_sibling" as const;

/** main's answer before the holder pass: the row, and whether the registry flags it dead. */
interface PreviousAnswer {
  row: SymbolRegistryRow;
  dead: boolean;
  registryTicker?: string;
}

function withHolderFlags(row: SymbolRegistryRow, delisted: boolean): SymbolRegistryRow {
  return { ...row, resolved_via: MOST_RECENT_HOLDER, delisted };
}

/**
 * Resolve the most recent holder for tickers without a live direct registry match.
 * `previous` contains the dead registry row or the alias answer, when available.
 *
 * 1. Incomplete identity evidence keeps the previous row with `resolution_degraded`,
 *    or returns null if there was no previous answer.
 * 2. A live holder answers from its own live registry row or from daily-store
 *    coverage. If the daily store is unreadable, the previous row is degraded.
 *    A confirmed unmodelled live holder keeps a reviewed same-company answer
 *    with `ticker_reassigned`; otherwise the ticker gets a refusal and null
 *    (`not_covered` when there was no previous answer).
 * 3. With no live holder, keep the previous row if available. Otherwise the
 *    ranked former holder needs a registry row or confirmed daily-store history.
 *
 * `resolved_via: "most_recent_holder"` marks rows built or relabelled by this
 * pass. `delisted` marks answers whose listing has ended.
 */
async function resolveMostRecentHolderRows(
  tickers: string[],
  extra: ExtraHolderCandidate[],
  previous: Map<string, PreviousAnswer>,
  options: ResolveTickerOptions,
): Promise<Map<string, SymbolRegistryRow | null>> {
  const out = new Map<string, SymbolRegistryRow | null>();
  if (!tickers.length) return out;
  // A kept answer is main's row; a dead registry row additionally carries
  // `delisted: true` (additive, same definition as the pass's own answers).
  const keep = (t: string): SymbolRegistryRow | null => {
    const p = previous.get(t);
    if (!p) return null;
    return p.dead ? { ...p.row, delisted: true } : p.row;
  };

  const lookup = await findMostRecentHolders(tickers, extra, { allowPinned: options.disclosing });
  for (const ticker of lookup.singleHolderEvidence) options.singleHolderEvidence?.add(ticker);

  const ids = [...new Set([...lookup.holders.values()].map((h) => h.bw_sym_id))];
  const symbolsById = new Map<string, Record<string, unknown>>();
  // Count-checked with per-key retry; an id still unread fails only the
  // tickers it holds.
  const holderRead = await readSymbolRowsChecked("symbol", ids);
  const unreadIds = holderRead.failed;
  for (const r of holderRead.rows) symbolsById.set(String(r.symbol), r);

  for (const t of tickers) {
    const holderId = lookup.holders.get(t)?.bw_sym_id;
    if (lookup.failed.has(t) || (holderId !== undefined && unreadIds.has(holderId))) {
      const kept = keep(t);
      out.set(t, kept ? { ...kept, resolution_degraded: true } : null);
      continue;
    }
    const h: TickerHolder | undefined = lookup.holders.get(t);
    const symRow = h ? symbolsById.get(h.bw_sym_id) : undefined;

    // The registry's own flag vetoes liveness too: a holder whose `symbols`
    // row (under any ticker) is flagged delisted is not a live holder.
    if (h?.live && symRow && isDeadSymbolRow(symRow)) {
      out.set(t, keep(t));
      continue;
    }
    if (h?.live) {
      const symLive = symRow && !isDeadSymbolRow(symRow) ? normalizeSymbolRow(symRow) : null;
      if (symLive && symLive.ticker.toUpperCase() === t) {
        out.set(t, symLive);
        continue;
      }
      if (h.in_daily_store === true) {
        out.set(
          t,
          withHolderFlags(
            symLive
              ? // Same security under its registry ticker: disclose that
                // ticker the way the share-class seam does (G.35).
                { ...symLive, ticker: t, modelled_ticker: symLive.ticker }
              : registryRowFromSecurityMaster(h.bw_sym_id, t, h.security_master),
            false,
          ),
        );
        continue;
      }
      const kept = keep(t);
      if (h.in_daily_store === null) {
        out.set(t, kept ? { ...kept, resolution_degraded: true } : null);
        continue;
      }
      const current_holder = { symbol: h.bw_sym_id, name: h.security_master?.company_name ?? null };
      const prior = previous.get(t);
      const former = prior && h.former_holders?.get(prior.row.symbol);
      if (kept && sameCompany(t, { id: kept.symbol, cik: former?.cik }, {
        id: h.bw_sym_id,
        cik: h.security_master?.cik,
        securityClass: h.security_master?.security_class,
        assetType: h.security_master?.asset_type,
      })) {
        out.set(t, { ...kept, ticker_reassigned: true, current_holder });
        continue;
      }
      if (!kept) {
        // We never answered this ticker for another company, so nothing says it changed hands.
        const name = current_holder.name && current_holder.name.toUpperCase() !== t ? ` (listed under ${current_holder.name})` : "";
        options.refusals?.set(t, { code: "not_covered", message: `We do not cover ${t}${name}.`, current_holder });
        out.set(t, null);
        continue;
      }
      const current_ticker = prior && !prior.dead && prior.registryTicker?.toUpperCase() !== t
        ? prior.registryTicker ?? null : null;
      const ended_on = current_ticker ? null : former?.ended_on ?? null;
      const formerName = kept.name ?? "The previous security";
      const nextStep = current_ticker ? ` ${formerName} now trades as ${current_ticker}.`
        : ended_on ? ` ${formerName} ended on ${ended_on}.` : "";
      options.refusals?.set(t, {
        code: "ticker_reassigned",
        message: `${t} now belongs to ${current_holder.name ?? current_holder.symbol}, which we do not cover.${nextStep}`,
        current_holder,
        former_holder: { symbol: kept.symbol, name: kept.name, current_ticker, ended_on },
      });
      out.set(t, null);
      continue;
    }

    if (previous.has(t)) {
      out.set(t, keep(t));
      continue;
    }
    if (!h) {
      out.set(t, null);
      continue;
    }

    // ds_daily unreadable: no new former-holder answer (servability and
    // label evidence unknown).
    if (h.in_daily_store === null) {
      out.set(t, null);
      continue;
    }
    const normalized = symRow ? normalizeSymbolRow(symRow) : null;
    if (normalized) {
      out.set(
        t,
        withHolderFlags(
          {
            ...normalized,
            ticker: t,
            modelled_ticker: normalized.ticker.toUpperCase() !== t ? normalized.ticker : null,
          },
          h.identity_delisted || isDeadSymbolRow(symRow),
        ),
      );
      continue;
    }
    // No registry row: answer only when ds_daily carries the identity — an
    // identity with no history would turn a 404 into an empty 200.
    out.set(
      t,
      h.in_daily_store === true
        ? withHolderFlags(
            // A closed identity whose final ds_daily labels (display and
            // listing) both name T: security_master's ticker is the older
            // one (CTRA's row still says COG), so it is not disclosed.
            registryRowFromSecurityMaster(
              h.bw_sym_id,
              t,
              h.security_master,
              !(h.identity_delisted && (h.label_score ?? 0) === 2), // allow-default: score - absent registry evidence has zero label matches
            ),
            h.identity_delisted,
          )
        : null,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Symbol resolution
// ---------------------------------------------------------------------------

export interface ResolveTickerOptions {
  /**
   * The caller surfaces resolutionDisclosure (resolved_via, delisted,
   * modelled_ticker): only then may a pinned open identity — ds_daily prices
   * it under the ticker on display and listing code while security_master
   * still names another ticker (BBBY today) — answer. Non-disclosing callers
   * (metrics, decompose, portfolio, chat, ...) never get such an answer.
   */
  disclosing?: boolean;
  /** Output for direct fundamentals hits that may use a sole known holder during an outage. */
  singleHolderEvidence?: Set<string>;
  refusals?: Map<string, TickerRefusal>;
}

async function resolveOwnProjectedSeries(
  projections: Map<string, TickerRefusal>,
  options: ResolveTickerOptions,
): Promise<Map<string, SymbolRegistryRow>> {
  const result = new Map<string, SymbolRegistryRow>();
  if (!projections.size) return result;
  const { holders } = await findMostRecentHolders([...projections.keys()], [], { allowPinned: true });
  for (const [ticker, refusal] of projections) {
    const holder = holders.get(ticker);
    const ownTicker = holder?.security_master?.ticker?.trim().toUpperCase();
    if (holder?.in_daily_store === true && ownTicker !== refusal.common_ticker &&
        (ownTicker === ticker || holder.label_score === 2)) {
      result.set(ticker, withHolderFlags(
        registryRowFromSecurityMaster(holder.bw_sym_id, ticker, holder.security_master),
        holder.identity_delisted,
      ));
    } else {
      options.refusals?.set(ticker, refusal);
    }
  }
  return result;
}

function projectSiblingRow(
  row: SymbolRegistryRow,
  raw: Record<string, unknown>,
  resolution: TickerResolution,
): SymbolRegistryRow {
  return {
    ...row,
    ticker: resolution.requested,
    is_modelled_class: false,
    modelled_ticker: row.ticker,
    share_class: resolution.requestedClass,
    modelled_share_class: resolution.modelledClass,
    resolved_via: SHARE_CLASS_SIBLING,
    ...(isDeadSymbolRow(raw) ? { sibling_delisted: true } : {}),
  };
}

export async function resolveSymbolByTicker(
  ticker: string,
  options: ResolveTickerOptions = {},
): Promise<SymbolRegistryRow | null> {
  const upper = ticker.toUpperCase();

  // Every registry row seen for the requested ticker (all dead rows feed the
  // holder pass, not only the pick).
  let directRows: Record<string, unknown>[] = [];
  let directReadFailed = false;
  let canonicalReadFailed = false;
  const tryResolveRaw = async (t: string): Promise<Record<string, unknown> | null> => {
    try {
      const admin = createAdminClient();
      // Recycled tickers leave >1 symbols row per display ticker (the sync
      // never prunes closed identities). maybeSingle() would throw and turn a
      // valid ticker into a 404 — instead fetch every row for the ticker (no
      // cap, so the pick matches resolveSymbolsByTickers), warn on a
      // collision, and pick deterministically: live identity first, then
      // lowest bw_sym_id (pickLiveRow).
      const { data, error, count } = await admin
        .from("symbols")
        .select("symbol, ticker, name, asset_type, sector_etf, subsector_etf, is_adr, metadata", {
          count: "exact",
        })
        .eq("ticker", t)
        .order("symbol", { ascending: true });
      // Same completeness rule as the batch read: missing count or a short
      // body is a failed read.
      if (error || typeof count !== "number" || ((data ?? []) as unknown[]).length < count) {
        console.error(`[V3 DAL] Error resolving ticker ${t}:`, error);
        if (t === upper) directReadFailed = true;
        else canonicalReadFailed = true;
        return null;
      }
      const rows = (data ?? []) as Record<string, unknown>[];
      if (t === upper) directRows = rows;
      const picked = pickLiveRow(rows);
      if (rows.length > 1) {
        console.warn(
          `[V3 DAL] Ticker ${t} matches multiple symbols: ${rows
            .map((r) => `${String(r.symbol)}${isDeadSymbolRow(r) ? "(dead)" : ""}`)
            .join(", ")} — picking ${String(picked?.symbol)} (live first, then bw_sym_id)`,
        );
      }
      return picked;
    } catch (error) {
      console.error(`[V3 DAL] Error resolving ticker ${t}:`, error);
      if (t === upper) directReadFailed = true;
      else canonicalReadFailed = true;
      return null;
    }
  };

  // 1. A live `symbols` row always wins.
  const direct = await tryResolveRaw(upper);
  const wrongLabel = direct && wrongRegistryLabel(upper, String(direct.symbol));
  if (wrongLabel) {
    options.refusals?.set(upper, wrongLabel);
    return null;
  }
  if (direct && !isDeadSymbolRow(direct)) return normalizeSymbolRow(direct);
  // The registry read failed: whatever it holds is unknown, so nothing else
  // may stand in for it (fail closed; the next request retries).
  if (directReadFailed) return null;

  // 1b. Coordinated rename (ERM3-68): the old ticker's row is superseded by an active rename. Its superseded_by
  // row answers when it is live (the alias leads to that row too, but the dead direct row would otherwise stay
  // the previous answer because the fund no longer holds the old ticker). A missing, dead or unreadable target
  // leaves resolution unchanged.
  const renamed = supersededByActiveRenameRow(directRows);
  if (renamed) {
    try {
      const { data, error } = await createAdminClient()
        .from("symbols")
        .select(SYMBOL_ROW_COLUMNS)
        .eq("symbol", supersededById(renamed))
        .maybeSingle();
      if (error) console.error(`[V3 DAL] Error reading rename target for ${upper}:`, error);
      const answer = error ? null : renamedTargetAnswer(upper, data as Record<string, unknown> | null);
      if (answer) return answer;
    } catch (err) {
      console.error(`[V3 DAL] Error reading rename target for ${upper}:`, err);
    }
  }

  if (!direct) {
    // 2. Route notation aliases and share-class projections through the
    // single resolveTicker seam (C.13). Notation (BRK.B → BRK-B) is the same
    // security and stays silent; a projection (GOOGL → GOOG) answers with a
    // sibling class's series and is carried on the row so renderers can
    // disclose it — relabelling without those fields is the G.35 defect.
    const resolution = await resolveTicker(upper);
    const refused = resolution.projected && projectionRefusal(upper, resolution.canonical);
    if (refused) {
      return (await resolveOwnProjectedSeries(new Map([[upper, refused]]), options)).get(upper) ?? null;
    }
    if (resolution.canonical !== upper) {
      const raw = await tryResolveRaw(resolution.canonical);
      const result = normalizeSymbolRow(raw);
      // The canonical row is unknown: nothing may stand in for it.
      if (canonicalReadFailed) return null;
      if (raw && result) {
        const wrong = wrongRegistryLabel(result.ticker, result.symbol);
        if (wrong) {
          options.refusals?.set(upper, wrong);
          return null;
        }
        if (!resolution.projected) {
          return result;
        }
        return projectSiblingRow(result, raw, resolution);
      }
    }
  }

  // 3. Historical-ticker recall (C.1'): query the security_aliases mirror so
  // renamed tickers (e.g. FB → META: BW-BBG000MM2P62) resolve to the
  // canonical bw_sym_id. The alias row (open or closed) is the previous
  // answer, subject to the holder pass below.
  const aliasStatus = { failed: false };
  const alias = await resolveAliasToCanonicalSymbol(upper, aliasStatus);
  if (aliasStatus.failed && !direct) return null;
  let aliasRaw: Record<string, unknown> | null = null;
  let aliasReadFailed = false;
  if (alias) {
    try {
      const { data, error } = await createAdminClient()
        .from("symbols")
        .select(SYMBOL_ROW_COLUMNS)
        .eq("symbol", alias.bw_sym_id)
        .maybeSingle();
      if (error) aliasReadFailed = true;
      else if (data) aliasRaw = data as Record<string, unknown>;
    } catch (err) {
      aliasReadFailed = true;
      console.error(`[V3 DAL] Error resolving alias canonical id ${alias.bw_sym_id}:`, err);
    }
  }
  // main's answer is unknown when the alias row could not be read: never
  // let a former holder stand in for it.
  if (aliasReadFailed && !direct) return null;
  // Surface the requested ticker label to the caller; the canonical
  // bw_sym_id lookup keeps the zarr loader happy.
  const aliasNormalized = aliasRaw ? normalizeSymbolRow(aliasRaw) : null;
  const aliasRow = aliasNormalized ? { ...aliasNormalized, ticker: upper } : null;

  // 4. Check current and former holders against the registry and daily store.
  const extra: ExtraHolderCandidate[] = [];
  for (const r of directRows) {
    if (isDeadSymbolRow(r)) extra.push({ ticker: upper, bw_sym_id: String(r.symbol), dead: true });
  }
  if (alias) extra.push({ ticker: upper, bw_sym_id: alias.bw_sym_id, alias_valid_to: alias.valid_to });
  const previous = new Map<string, PreviousAnswer>();
  const directRow = direct ? normalizeSymbolRow(direct) : null;
  if (directRow) previous.set(upper, { row: directRow, dead: true });
  else if (aliasRow) previous.set(upper, { row: aliasRow, dead: isDeadSymbolRow(aliasRaw), registryTicker: aliasNormalized?.ticker });
  return (
    (await resolveMostRecentHolderRows([upper], extra, previous, options)).get(upper) ??
    null
  );
}

/**
 * `symbols` rows where `col` is in `values`: chunks of 200 with an exact
 * count; a chunk that errors or comes back short is retried one key at a
 * time, and only keys that still fail are reported (never a partial set).
 */
async function readSymbolRowsChecked(
  col: "ticker" | "symbol",
  values: string[],
): Promise<{ rows: Record<string, unknown>[]; failed: Set<string> }> {
  const admin = createAdminClient();
  const rows: Record<string, unknown>[] = [];
  const failed = new Set<string>();
  const once = async (keys: string[]): Promise<boolean> => {
    try {
      const { data, error, count } = await admin
        .from("symbols")
        .select(SYMBOL_ROW_COLUMNS, { count: "exact" })
        .in(col, keys);
      const got = (data ?? []) as Record<string, unknown>[];
      if (error || typeof count !== "number" || got.length < count) {
        console.error(`[V3 DAL] symbols ${col} read failed or short:`, error ?? count);
        return false;
      }
      rows.push(...got);
      return true;
    } catch (e) {
      console.error(`[V3 DAL] symbols ${col} read failed:`, e);
      return false;
    }
  };
  for (let i = 0; i < values.length; i += 200) {
    const slice = values.slice(i, i + 200);
    if (await once(slice)) continue;
    for (const k of slice) {
      if (slice.length === 1 || !(await once([k]))) failed.add(k);
    }
  }
  return { rows, failed };
}

export async function resolveSymbolsByTickers(
  tickers: string[],
  options: ResolveTickerOptions & {
    /** Filled with the tickers this call already ran through the holder pass. */
    holderPassed?: Set<string>;
  } = {},
): Promise<Map<string, SymbolRegistryRow>> {
  const upperTickers = tickers.map(t => t.toUpperCase());
  const result = new Map<string, SymbolRegistryRow>();
  // Declared outside the try so an unexpected throw still returns main's
  // dead-row answers (main stored them before anything that can throw).
  const deadDirect = new Map<string, Record<string, unknown>>();

  try {
    // Chunked so no response approaches PostgREST's row cap (a dropped live
    // row would otherwise look like a missing ticker).
    // A chunk that errors or comes back shorter than its exact count drops
    // only its own tickers (no answer, as main gave none on error), never the
    // whole call, and never lets a partial row set reach pickLiveRow.
    // Per-key retry: only a ticker whose own read keeps failing is dropped
    // (main dropped the whole call on any error).
    const direct = await readSymbolRowsChecked("ticker", [...new Set(upperTickers)]);
    const data = direct.rows;
    const unreadTickers = new Set<string>(direct.failed);

    // Recycled tickers leave >1 row per display ticker. Group per ticker and
    // keep pickLiveRow's choice (live identity first, then lowest bw_sym_id —
    // the same pick as resolveSymbolByTicker), never silent last-wins.
    const byTicker = new Map<string, Record<string, unknown>[]>();
    for (const row of data) {
      const t = String(row.ticker ?? "").toUpperCase();
      const requestedKey = upperTickers.find(ut => ut === t) ?? t;
      const bucket = byTicker.get(requestedKey) ?? [];
      bucket.push(row);
      byTicker.set(requestedKey, bucket);
    }
    // A dead pick (every row for the ticker is delisted) does not answer
    // yet: like resolveSymbolByTicker it competes in the most-recent-holder
    // pass below, so a live holder outside `symbols` still wins.
    const deadRowsByTicker = new Map<string, Record<string, unknown>[]>();
    for (const [requestedKey, rows] of byTicker) {
      const picked = pickLiveRow(rows);
      const normalized = normalizeSymbolRow(picked);
      if (!normalized || !picked) continue;
      if (rows.length > 1) {
        console.warn(
          `[V3 DAL] Ticker ${requestedKey} matches multiple symbols: ${rows
            .map(r => `${String(r.symbol)}${isDeadSymbolRow(r) ? "(dead)" : ""}`)
            .join(", ")} — keeping ${normalized.symbol} (live first, then bw_sym_id)`,
        );
      }
      const wrong = wrongRegistryLabel(requestedKey, normalized.symbol);
      if (wrong) {
        options.refusals?.set(requestedKey, wrong);
        unreadTickers.add(requestedKey);
        continue;
      }
      if (isDeadSymbolRow(picked)) {
        deadDirect.set(requestedKey, picked);
        deadRowsByTicker.set(requestedKey, rows.filter(r => isDeadSymbolRow(r)));
        continue;
      }
      result.set(requestedKey, normalized);
    }

    // Coordinated rename (same rule as resolveSymbolByTicker step 1b): a ticker whose registry row is superseded
    // by an active rename answers with the live superseded_by row. Unread, missing or dead targets change nothing.
    const renameTargets = new Map<string, string>();
    for (const [t, rows] of deadRowsByTicker) {
      const renamed = supersededByActiveRenameRow(rows);
      if (renamed) renameTargets.set(t, supersededById(renamed));
    }
    if (renameTargets.size > 0) {
      const targetRead = await readSymbolRowsChecked("symbol", [...new Set(renameTargets.values())]);
      const targetsById = new Map(targetRead.rows.map((r) => [String(r.symbol), r]));
      for (const [t, id] of renameTargets) {
        const answer = renamedTargetAnswer(t, targetsById.get(id));
        if (!answer) continue;
        result.set(t, answer);
        deadDirect.delete(t);
        deadRowsByTicker.delete(t);
      }
    }

    // Seam fallback for missing tickers (C.13): notation aliases and
    // share-class projections both come from resolveTicker, never a local
    // pair list. Projections carry the disclosure fields; notation stays
    // silent (same security).
    const missing = upperTickers.filter(
      t => !result.has(t) && !deadDirect.has(t) && !unreadTickers.has(t),
    );
    if (missing.length === 0 && deadDirect.size === 0) return result;

    const resolutions = new Map<string, TickerResolution>();
    for (const requested of missing) {
      resolutions.set(requested, await resolveTicker(requested));
    }
    // One canonical can answer several requested spellings (BRK.B and BRK-A
    // both land on BRK-B), so fan the row back out to every requester.
    const canonicalToRequested = new Map<string, string[]>();
    const refusedProjections = new Map<string, TickerRefusal>();
    for (const [requested, res] of resolutions) {
      const refused = res.projected && projectionRefusal(requested, res.canonical);
      if (refused) {
        refusedProjections.set(requested, refused);
        unreadTickers.add(requested);
        continue;
      }
      if (res.canonical === requested) continue;
      const list = canonicalToRequested.get(res.canonical) ?? [];
      list.push(requested);
      canonicalToRequested.set(res.canonical, list);
    }

    for (const [ticker, row] of await resolveOwnProjectedSeries(refusedProjections, options)) result.set(ticker, row);

    if (canonicalToRequested.size > 0) {
      // Chunked and count-checked like the direct read; a failed chunk
      // leaves its requesters unanswered here (single would also miss).
      const seamRead = await readSymbolRowsChecked("ticker", Array.from(canonicalToRequested.keys()));
      const aliasData = seamRead.rows;
      // A canonical that cannot be read (after per-key retry) leaves its
      // requesters unanswered, like the single resolver: nothing stands in.
      for (const c of seamRead.failed) {
        for (const r of canonicalToRequested.get(c) ?? []) unreadTickers.add(r);
      }

      // Same pick as resolveSymbolByTicker's tryResolve: live first, then
      // lowest bw_sym_id, per canonical ticker.
      const canonicalRows = new Map<string, Record<string, unknown>[]>();
      for (const row of aliasData) {
        const key = String(row.ticker ?? "");
        canonicalRows.set(key, [...(canonicalRows.get(key) ?? []), row]);
      }
      for (const rows of canonicalRows.values()) {
        const raw = pickLiveRow(rows);
        const normalized = normalizeSymbolRow(raw);
        if (!raw || !normalized) continue;
        for (const requested of canonicalToRequested.get(normalized.ticker) ?? []) {
          if (result.has(requested)) continue;
          const wrong = wrongRegistryLabel(normalized.ticker, normalized.symbol);
          if (wrong) {
            options.refusals?.set(requested, wrong);
            unreadTickers.add(requested);
            continue;
          }
          const res = resolutions.get(requested);
          if (res?.projected) {
            result.set(requested, projectSiblingRow(normalized, raw, res));
          } else {
            result.set(requested, { ...normalized, ticker: requested });
          }
        }
      }
    }

    // Historical-ticker recall (C.1'): for any tickers still missing after
    // direct + hardcoded alias passes, consult the security_aliases mirror.
    // The holder pass checks the alias against current ownership.
    const stillMissing = upperTickers.filter(t => !result.has(t) && !unreadTickers.has(t));
    const aliasRawBySymbol = new Map<string, Record<string, unknown>>();
    let canonicalMap = new Map<string, { bw_sym_id: string; valid_to: string | null }>();
    if (stillMissing.length > 0) {
      const aliasStatus: { failed: boolean; failedTickers?: Set<string> } = { failed: false };
      canonicalMap = await resolveAliasesToCanonicalSymbols(stillMissing, aliasStatus);
      // A ticker whose alias answer is unknown gets no former holder (same as
      // single); the other tickers are unaffected.
      for (const t of aliasStatus.failedTickers ?? []) if (!deadDirect.has(t)) unreadTickers.add(t);
      const canonicalIds = Array.from(new Set([...canonicalMap.values()].map(v => v.bw_sym_id)));
      if (canonicalIds.length > 0) {
        // Chunked and count-checked; a failed chunk leaves its tickers
        // unanswered (single returns not-found too) so a former holder never
        // stands in for an alias answer that could not be read.
        const aliasRead = await readSymbolRowsChecked("symbol", canonicalIds);
        for (const t of stillMissing) {
          const hit = canonicalMap.get(t);
          if (hit && aliasRead.failed.has(hit.bw_sym_id) && !deadDirect.has(t)) unreadTickers.add(t);
        }
        for (const row of aliasRead.rows) {
          if (row?.symbol) aliasRawBySymbol.set(String(row.symbol), row);
        }
      }
    }

    // Most-recent-holder pass (same rules as resolveSymbolByTicker step 4).
    const unresolved = upperTickers.filter(t => !result.has(t) && !unreadTickers.has(t));
    for (const t of unresolved) options.holderPassed?.add(t);
    if (unresolved.length > 0) {
      const extra: ExtraHolderCandidate[] = [];
      const previous = new Map<string, PreviousAnswer>();
      for (const t of unresolved) {
        const dead = deadDirect.get(t);
        const hit = canonicalMap.get(t);
        for (const r of deadRowsByTicker.get(t) ?? []) {
          extra.push({ ticker: t, bw_sym_id: String(r.symbol), dead: true });
        }
        if (hit) extra.push({ ticker: t, bw_sym_id: hit.bw_sym_id, alias_valid_to: hit.valid_to });
        const deadRow = normalizeSymbolRow(dead ?? null);
        const aliasRaw = hit ? aliasRawBySymbol.get(hit.bw_sym_id) ?? null : null;
        const aliasRow = normalizeSymbolRow(aliasRaw);
        if (deadRow) previous.set(t, { row: deadRow, dead: true });
        else if (aliasRow) {
          previous.set(t, { row: { ...aliasRow, ticker: t }, dead: isDeadSymbolRow(aliasRaw), registryTicker: aliasRow.ticker });
        }
      }
      const answers = await resolveMostRecentHolderRows(
        unresolved,
        extra,
        previous,
        options,
      );
      for (const t of unresolved) {
        const row = answers.get(t);
        if (row) result.set(t, row);
      }
    }

    return result;
  } catch (error) {
    console.error("[V3 DAL] Error batch resolving tickers:", error);
    for (const [t, raw] of deadDirect) {
      if (result.has(t)) continue;
      const row = normalizeSymbolRow(raw);
      if (row) result.set(t, { ...row, delisted: true, resolution_degraded: true });
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// Security history
// ---------------------------------------------------------------------------

/** True when `fetchHistory` / `fetchBatchHistory` read daily metrics from GCS Zarr. */
export function isZarrHistoryPath(keys: V3MetricKey[], periodicity: V3Periodicity): boolean {
  if (periodicity !== "daily") return false;
  for (const k of keys) {
    if (ZARR_UNSUPPORTED_DAILY_KEYS.has(k)) return false;
    if (isRankingMetricKey(k as string)) return false;
    if (!getZarrSpec(k)) return false;
  }
  return keys.length > 0;
}

/**
 * Same as `fetchHistory` but reports the data source for `_metadata.data_source`.
 *
 * Pure-Zarr history: as of the `security_history` → Zarr SSOT cutover, this
 * function always goes to Zarr. Cases that used to fall through to Supabase
 * EAV (non-daily periodicity, `*_beta` historical range, rankings via this
 * code path, unknown metric keys) now return empty rows + a warning — the
 * Supabase `security_history` table is no longer a history source.
 *   - Rankings: use `fetchTopRankingsSnapshot` / `fetchRankingsFromSecurityHistory`
 *     which read from `ds_rankings_*.zarr` directly.
 *   - Non-daily: pending `TeoAggregator` (Phase 2.5) which will fold daily
 *     Zarr slices into monthly/YTD/rolling aggregates on the fly.
 *   - `*_beta` range: not currently requested by any caller; when needed,
 *     add `ds_erm3_betas_*` adapter to zarr-metric-registry + zarr-reader.
 */
export async function fetchHistoryWithSource(
  symbol: string,
  keys: V3MetricKey[],
  options: FetchHistoryOptions = {},
): Promise<{
  rows: SecurityHistoryRow[];
  dataSource: HistoryDataSource;
  historyStarts: Record<string, string>;
}> {
  const {
    periodicity = "daily",
    startDate,
    endDate,
    orderBy = "asc",
  } = options;

  if (!isZarrHistoryPath(keys, periodicity)) {
    console.warn("[V3 DAL] History request outside Zarr coverage — returning empty", {
      symbol,
      periodicity,
      keyCount: keys.length,
    });
    return { rows: [], dataSource: "zarr", historyStarts: {} };
  }

  const { rows, historyStarts } = await readHistorySlice({
    symbols: [symbol],
    keys,
    periodicity,
    startDate,
    endDate,
    orderBy,
  });
  if (rows.length === 0) {
    console.warn("[V3 DAL] Zarr history returned empty rows", { symbol, keyCount: keys.length });
  }
  return { rows, dataSource: "zarr", historyStarts };
}

/** Daily factor history: consolidated Zarr on GCS (see docs/API_HISTORY_SUPABASE_AND_ZARR.md). */
export async function fetchHistory(
  symbol: string,
  keys: V3MetricKey[],
  options: FetchHistoryOptions = {},
): Promise<SecurityHistoryRow[]> {
  const { rows } = await fetchHistoryWithSource(symbol, keys, options);
  return rows;
}

export async function fetchBatchHistory(
  symbols: string[],
  keys: V3MetricKey[],
  options: FetchHistoryOptions = {},
): Promise<SecurityHistoryRow[]> {
  const {
    periodicity = "daily",
    startDate,
    endDate,
    orderBy = "asc",
  } = options;

  if (symbols.length === 0) return [];

  if (!isZarrHistoryPath(keys, periodicity)) {
    console.warn("[V3 DAL] Batch history request outside Zarr coverage — returning empty", {
      symbolCount: symbols.length,
      periodicity,
      keyCount: keys.length,
    });
    return [];
  }

  const { rows } = await readHistorySlice({
    symbols,
    keys,
    periodicity,
    startDate,
    endDate,
    orderBy,
  });
  if (rows.length === 0) {
    console.warn("[V3 DAL] Zarr batch history returned empty rows", {
      symbolCount: symbols.length,
      keyCount: keys.length,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// security_history_latest (fast path)
// ---------------------------------------------------------------------------

// The table holds stocks only: an ETF row in it is a leftover that nothing refreshes. Its readers below skip ETFs.
export async function fetchLatestSummary(
  symbol: string,
  periodicity: V3Periodicity = "daily",
): Promise<{ teo: string; metrics: Record<string, number | null> } | null> {
  try {
    if (await isEtfStoreSymbol(symbol)) return null;
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("security_history_latest")
      .select("*")
      .eq("symbol", symbol)
      .eq("periodicity", periodicity)
      .maybeSingle();

    if (error || !data) return null;

    const row = data as LatestSummaryRow;
    return {
      teo: row.teo,
      metrics: {
        returns_gross: row.returns_gross,
        vol_23d: row.vol_23d,
        price_close: row.price_close,
        market_cap: row.market_cap,
        l1_mkt_hr: row.l1_mkt_hr,
        l1_mkt_er: row.l1_mkt_er,
        l1_res_er: row.l1_res_er,
        l1_cfr: row.l1_cfr ?? null,
        l1_fr: row.l1_fr ?? null,
        l1_rr: row.l1_rr ?? null,
        l2_mkt_hr: row.l2_mkt_hr,
        l2_sec_hr: row.l2_sec_hr,
        l2_mkt_er: row.l2_mkt_er,
        l2_sec_er: row.l2_sec_er,
        l2_res_er: row.l2_res_er,
        l2_cfr: row.l2_cfr ?? null,
        l2_fr: row.l2_fr ?? null,
        l2_rr: row.l2_rr ?? null,
        l3_mkt_hr: row.l3_mkt_hr,
        l3_sec_hr: row.l3_sec_hr,
        l3_sub_hr: row.l3_sub_hr,
        l3_mkt_er: row.l3_mkt_er,
        l3_sec_er: row.l3_sec_er,
        l3_sub_er: row.l3_sub_er,
        l3_res_er: row.l3_res_er,
        l3_cfr: row.l3_cfr ?? null,
        l3_fr: row.l3_fr ?? null,
        l3_rr: row.l3_rr ?? null,
        lstar_rr: row.lstar_rr ?? null,
        lstar_level: row.lstar_level ?? null,
        stock_var: row.stock_var,
        l1_mkt_beta: row.l1_mkt_beta ?? null,
        l2_sec_beta: row.l2_sec_beta ?? null,
        l3_sub_beta: row.l3_sub_beta ?? null,
        size_beta: row.size_beta ?? null,
        value_beta: row.value_beta ?? null,
      },
    };
  } catch (error) {
    console.error(`[V3 DAL] Error fetching latest summary for ${symbol}:`, error);
    return null;
  }
}

export async function fetchBatchLatestSummary(
  symbols: string[],
  periodicity: V3Periodicity = "daily",
): Promise<Map<string, { teo: string; metrics: Record<string, number | null> }>> {
  if (symbols.length === 0) return new Map();

  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("security_history_latest")
      .select("*")
      .in("symbol", symbols)
      .eq("periodicity", periodicity);

    if (error) {
      console.error("[V3 DAL] Error fetching batch latest summary:", error);
      return new Map();
    }

    const result = new Map<string, { teo: string; metrics: Record<string, number | null> }>();
    for (const row of (data ?? []) as LatestSummaryRow[]) {
      if (await isEtfStoreSymbol(row.symbol)) continue;
      result.set(row.symbol, {
        teo: row.teo,
        metrics: {
          returns_gross: row.returns_gross,
          vol_23d: row.vol_23d,
          price_close: row.price_close,
          market_cap: row.market_cap,
          l1_mkt_hr: row.l1_mkt_hr,
          l1_mkt_er: row.l1_mkt_er,
          l1_res_er: row.l1_res_er,
          l1_cfr: row.l1_cfr ?? null,
          l1_fr: row.l1_fr ?? null,
          l1_rr: row.l1_rr ?? null,
          l2_mkt_hr: row.l2_mkt_hr,
          l2_sec_hr: row.l2_sec_hr,
          l2_mkt_er: row.l2_mkt_er,
          l2_sec_er: row.l2_sec_er,
          l2_res_er: row.l2_res_er,
          l2_cfr: row.l2_cfr ?? null,
          l2_fr: row.l2_fr ?? null,
          l2_rr: row.l2_rr ?? null,
          l3_mkt_hr: row.l3_mkt_hr,
          l3_sec_hr: row.l3_sec_hr,
          l3_sub_hr: row.l3_sub_hr,
          l3_mkt_er: row.l3_mkt_er,
          l3_sec_er: row.l3_sec_er,
          l3_sub_er: row.l3_sub_er,
          l3_res_er: row.l3_res_er,
          l3_cfr: row.l3_cfr ?? null,
          l3_fr: row.l3_fr ?? null,
          l3_rr: row.l3_rr ?? null,
          lstar_rr: row.lstar_rr ?? null,
          lstar_level: row.lstar_level ?? null,
          stock_var: row.stock_var,
          l1_mkt_beta: row.l1_mkt_beta ?? null,
          l2_sec_beta: row.l2_sec_beta ?? null,
          l3_sub_beta: row.l3_sub_beta ?? null,
        },
      });
    }
    return result;
  } catch (error) {
    console.error("[V3 DAL] Error fetching batch latest summary:", error);
    return new Map();
  }
}

// ---------------------------------------------------------------------------
// Latest metrics when `security_history_latest` is unavailable (EAV tail read)
// ---------------------------------------------------------------------------

export async function fetchLatestMetrics(
  symbol: string,
  keys: V3MetricKey[],
  periodicity: V3Periodicity = "daily",
  asOf?: string,
): Promise<{ teo: string; metrics: Record<string, number | null> } | null> {
  const { latest } = await fetchLatestMetricsWithHistoryStart(
    symbol,
    keys,
    periodicity,
    asOf,
  );
  return latest;
}

export async function fetchLatestMetricsWithHistoryStart(
  symbol: string,
  keys: V3MetricKey[],
  periodicity: V3Periodicity = "daily",
  asOf?: string,
): Promise<{
  latest: { teo: string; metrics: Record<string, number | null> } | null;
  historyStart: string | null;
}> {
  try {
    const options: FetchHistoryOptions = {
      periodicity,
      orderBy: "desc",
    };
    if (asOf) {
      // Historical as-of (reality mode, report_date basis — ADR 2026-08-01):
      // cap the window at the requested date so the newest complete row
      // ≤ asOf is served, never a later one. Same lookback as the latest path.
      const start = new Date(`${asOf}T12:00:00Z`);
      start.setUTCDate(start.getUTCDate() - ZARR_LATEST_METRICS_LOOKBACK_DAYS);
      options.startDate = start.toISOString().slice(0, 10);
      options.endDate = asOf;
    } else if (isZarrHistoryPath(keys, periodicity)) {
      const meta = await getRiskMetadata();
      const end = meta.data_as_of;
      const start = new Date(`${end}T12:00:00Z`);
      start.setUTCDate(start.getUTCDate() - ZARR_LATEST_METRICS_LOOKBACK_DAYS);
      options.startDate = start.toISOString().slice(0, 10);
      options.endDate = end;
    }

    const { rows: data, historyStarts } = await fetchHistoryWithSource(
      symbol,
      keys,
      options,
    );
    const historyStart = historyStarts[symbol] ?? null;

    if (!data || data.length === 0) return { latest: null, historyStart };

    const byDate = new Map<string, Map<string, number | null>>();
    for (const row of data) {
      if (!byDate.has(row.teo)) byDate.set(row.teo, new Map());
      byDate.get(row.teo)!.set(row.metric_key, row.metric_value);
    }

    const sortedDates = Array.from(byDate.keys()).sort().reverse();

    for (const date of sortedDates) {
      const metricsMap = byDate.get(date)!;
      if (keys.every(k => metricsMap.has(k))) {
        return {
          latest: { teo: date, metrics: Object.fromEntries(metricsMap.entries()) },
          historyStart,
        };
      }
    }

    const mostRecentDate = sortedDates[0];
    const metricsMap = byDate.get(mostRecentDate)!;
    return {
      latest: { teo: mostRecentDate, metrics: Object.fromEntries(metricsMap.entries()) },
      historyStart,
    };
  } catch (error) {
    console.error(`[V3 DAL] Error fetching latest metrics for ${symbol}:`, error);
    return { latest: null, historyStart: null };
  }
}

/** `teo` is more than a week before the data date: figures dated then are not current. */
export function isBehindDataDate(teo: string, dataAsOf: string): boolean {
  return !((Date.parse(dataAsOf) - Date.parse(teo)) / 86_400_000 <= LATEST_ROW_STALE_AFTER_DAYS);
}

/** The newest Zarr session with every `required` figure, stepping back within a week of the data date; else null. */
async function newestSessionWith(
  symbol: string,
  required: V3MetricKey[],
  zarrKeys: V3MetricKey[],
  dataAsOf: string,
): Promise<Awaited<ReturnType<typeof fetchLatestMetrics>>> {
  let asOf: string | undefined;
  for (;;) {
    const zarr = await fetchLatestMetrics(symbol, zarrKeys, "daily", asOf);
    if (!zarr || isBehindDataDate(zarr.teo, dataAsOf)) return null;
    if (required.every((k) => zarr.metrics[k] != null)) return zarr;
    asOf = new Date(Date.parse(zarr.teo) - 86_400_000).toISOString().slice(0, 10);
  }
}

/**
 * The newer Zarr figures for a symbol whose `security_history_latest` row is no longer refreshed, or null to keep the
 * row: a security whose listing ended keeps its last figures.
 */
async function newerThanStaleRow(
  symbol: string,
  row: { teo: string; metrics: Record<string, number | null> },
  zarrKeys: V3MetricKey[],
): Promise<Awaited<ReturnType<typeof fetchLatestMetrics>>> {
  const known = zarrKeys.filter((k) => row.metrics[k] != null);
  if (known.length === 0) return null;
  const { data_as_of } = await getRiskMetadata();
  return isBehindDataDate(row.teo, data_as_of) ? newestSessionWith(symbol, known, zarrKeys, data_as_of) : null;
}

/** An ETF's latest figures, from the ETF store only. A session with no close gives way to the one before it. */
async function latestEtfMetrics(symbol: string, zarrKeys: V3MetricKey[]): Promise<Awaited<ReturnType<typeof fetchLatestMetrics>>> {
  if (zarrKeys.length === 0) return null;
  const priced = zarrKeys.includes("price_close")
    ? await newestSessionWith(symbol, ["price_close"], zarrKeys, (await getRiskMetadata()).data_as_of)
    : null;
  return priced ?? fetchLatestMetrics(symbol, zarrKeys, "daily");
}

export async function fetchLatestMetricsWithFallback(
  symbol: string,
  keys: V3MetricKey[],
  periodicity: V3Periodicity = "daily",
): Promise<{ teo: string; metrics: Record<string, number | null> } | null> {
  // Ask zarr only for keys it carries: one Supabase-only key (e.g. l2_sec_beta)
  // makes the whole zarr read return empty, which silently nulled every overlay
  // key requested beside it.
  const zarrKeys = keys.filter((k) => isZarrHistoryPath([k], periodicity));

  const daily = periodicity === "daily";
  const isEtf = daily && (await isEtfStoreSymbol(symbol));
  const fromLatest = isEtf ? null : await fetchLatestSummary(symbol, periodicity);
  const newer = isEtf ? await latestEtfMetrics(symbol, zarrKeys) : daily && fromLatest ? await newerThanStaleRow(symbol, fromLatest, zarrKeys) : null;
  if (isEtf && !newer) return null;
  if (newer) {
    // One date for every figure: nothing is carried over from the old row.
    return { teo: newer.teo, metrics: Object.fromEntries(keys.map((k) => [k, newer.metrics[k] ?? null])) };
  }

  const requestedHrOverlay = keys.some((k) => HEDGE_RATIO_ZARR_OVERLAY_KEYS.has(k));
  const requestedLstarOverlay = keys.some((k) => LSTAR_ZARR_OVERLAY_KEYS.has(k));
  const requestedStockSpecificOverlay = keys.some((k) =>
    STOCK_SPECIFIC_ZARR_OVERLAY_KEYS.has(k),
  );
  const needZarrOverlay =
    fromLatest != null &&
    ((requestedHrOverlay &&
      keys.some((k) => {
        if (!HEDGE_RATIO_ZARR_OVERLAY_KEYS.has(k)) return false;
        const v = fromLatest.metrics[k];
        return v == null || v === 0;
      })) ||
      (requestedLstarOverlay &&
        keys.some((k) => {
          if (!LSTAR_ZARR_OVERLAY_KEYS.has(k)) return false;
          return fromLatest.metrics[k] == null;
        })) ||
      (requestedStockSpecificOverlay &&
        keys.some((k) => {
          if (!STOCK_SPECIFIC_ZARR_OVERLAY_KEYS.has(k)) return false;
          return fromLatest.metrics[k] == null;
        })));

  let fromZarr: Awaited<ReturnType<typeof fetchLatestMetrics>> = null;
  if ((fromLatest == null || needZarrOverlay) && zarrKeys.length > 0) {
    fromZarr = await fetchLatestMetrics(symbol, zarrKeys, periodicity);
  }

  if (!fromLatest && !fromZarr) return null;

  const filtered: Record<string, number | null> = {};
  for (const k of keys) {
    const l = fromLatest?.metrics[k];
    const z = fromZarr?.metrics[k];
    if (HEDGE_RATIO_ZARR_OVERLAY_KEYS.has(k)) {
      if (l != null && l !== 0) {
        filtered[k] = l;
      } else {
        filtered[k] = z != null ? z : l ?? null;
      }
    } else if (LSTAR_ZARR_OVERLAY_KEYS.has(k)) {
      filtered[k] = l != null ? l : z ?? null;
    } else if (STOCK_SPECIFIC_ZARR_OVERLAY_KEYS.has(k)) {
      filtered[k] = l != null ? l : z ?? null;
    } else {
      filtered[k] = l ?? z ?? null;
    }
  }

  const teo = fromLatest?.teo ?? fromZarr?.teo ?? "";
  return { teo, metrics: filtered };
}

// ---------------------------------------------------------------------------
// Trading calendar
// ---------------------------------------------------------------------------

export async function fetchTradingCalendar(
  periodicity: V3Periodicity = "daily",
): Promise<string[]> {
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("trading_calendar")
      .select("teo")
      .eq("periodicity", periodicity)
      .order("teo", { ascending: true });

    if (error) {
      console.error("[V3 DAL] Error fetching trading calendar:", error);
      return [];
    }
    return (data ?? []).map((r: { teo: string }) => r.teo);
  } catch (error) {
    console.error("[V3 DAL] Error fetching trading calendar:", error);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Rankings
// ---------------------------------------------------------------------------

export async function fetchRankingsFromSecurityHistory(
  symbol: string,
  filters?: { metric?: string; cohort?: string; window?: string },
): Promise<{ teo: string | null; rankings: RankingResult[] }> {
  const windows = filters?.window ? [filters.window] : [...RANKING_WINDOWS];
  const cohorts = filters?.cohort ? [filters.cohort] : [...RANKING_COHORTS];
  const metrics = filters?.metric ? [filters.metric] : [...RANKING_METRICS];

  // Build the (window, cohort, metric) prefix list. The pipeline only writes
  // PIT-only metrics under the `1d` window (mkt_cap, er_l1/2/3); requesting
  // them at other windows returns nulls from the Zarr reader, matching the
  // prior Supabase behavior of "row not present."
  const prefixes: { window: string; cohort: string; metric: string; prefix: string }[] = [];
  for (const w of windows) {
    for (const c of cohorts) {
      for (const m of metrics) {
        prefixes.push({ window: w, cohort: c, metric: m, prefix: `${w}_${c}_${m}` });
      }
    }
  }

  try {
    // Pure-Zarr path: ds_rankings_*.zarr is chunked {teo: 1, symbol: -1}, so
    // each variable's read is exactly one chunk fetch. Per-symbol-all-rankings
    // costs (2 × prefixes.length) parallel ~12KB fetches — dominated by GCS
    // round-trip latency, not bytes.
    const snapshot = await readSymbolRankSnapshot(
      symbol,
      prefixes.map((p) => p.prefix),
    );

    if (!snapshot.teo) return { teo: null, rankings: [] };

    const byPrefix = new Map<string, { rank_ordinal: number | null; cohort_size: number | null }>();
    for (const r of snapshot.results) {
      byPrefix.set(r.prefix, { rank_ordinal: r.rank_ordinal, cohort_size: r.cohort_size });
    }

    const rankings: RankingResult[] = prefixes.map(({ window: w, cohort: c, metric: m, prefix }) => {
      const v = byPrefix.get(prefix) ?? { rank_ordinal: null, cohort_size: null };
      const rankPercentile =
        v.rank_ordinal != null && v.cohort_size != null && v.cohort_size > 0
          ? (1 - (v.rank_ordinal - 1) / v.cohort_size) * 100
          : null;
      return {
        metric: m,
        cohort: c,
        window: w,
        rank_ordinal: v.rank_ordinal,
        cohort_size: v.cohort_size,
        rank_percentile: rankPercentile,
      };
    });

    return { teo: snapshot.teo, rankings };
  } catch (error) {
    console.error(`[V3 DAL] Error fetching rankings for ${symbol}:`, error);
    return { teo: null, rankings: [] };
  }
}

/** One row for GET /rankings/top (best rank ordinal first). */
export interface TopRankingRow {
  symbol: string;
  ticker: string;
  rank_ordinal: number;
  cohort_size: number | null;
  rank_percentile: number | null;
}

/**
 * Cross-sectional leaderboard: symbols with lowest rank_ordinal at latest `teo` for
 * `rank_ord_{window}_{cohort}_{metric}` (rank 1 = best; percentile 100 = best).
 */
export async function fetchTopRankingsSnapshot(params: {
  metric: string;
  cohort: string;
  window: string;
  limit: number;
}): Promise<{ teo: string | null; rows: TopRankingRow[] }> {
  const { metric, cohort, window, limit } = params;
  const prefix = `${window}_${cohort}_${metric}`;

  try {
    // Pure-Zarr path: ds_rankings_*.zarr is chunked {teo: 1, symbol: -1}, so
    // a single latest-teo cross-section read touches one chunk per variable
    // (~12KB at ~3000 symbols × float32). Replaces three Supabase EAV queries
    // against security_history.
    const snapshot = await readLatestRankSnapshot(prefix, limit);
    if (!snapshot.teo || snapshot.rows.length === 0) {
      return { teo: snapshot.teo, rows: [] };
    }

    // Symbol → ticker resolution stays relational. The set is bounded by
    // `limit` (capped at 100), so this is a tiny IN-list query.
    const symbols = snapshot.rows.map((r) => r.symbol);
    const admin = createAdminClient();
    const { data: symRows } = await admin
      .from("symbols")
      .select("symbol, ticker")
      .in("symbol", symbols);

    const tickerBySymbol = new Map<string, string>();
    for (const r of symRows ?? []) {
      tickerBySymbol.set(
        (r as { symbol: string; ticker: string }).symbol,
        (r as { symbol: string; ticker: string }).ticker,
      );
    }

    const rows: TopRankingRow[] = snapshot.rows.map((r) => {
      const rankPercentile =
        r.cohort_size != null && r.cohort_size > 0
          ? (1 - (r.rank_ordinal - 1) / r.cohort_size) * 100
          : null;
      return {
        symbol: r.symbol,
        ticker: tickerBySymbol.get(r.symbol) ?? r.symbol,
        rank_ordinal: r.rank_ordinal,
        cohort_size: r.cohort_size,
        rank_percentile: rankPercentile,
      };
    });

    return { teo: snapshot.teo, rows };
  } catch (error) {
    console.error("[V3 DAL] Error fetching top rankings:", error);
    return { teo: null, rows: [] };
  }
}

/** Percentile bucket 1 = best decile (percentile >= 90). */
export function rankDecileFromPercentile(rankPercentile: number): number {
  return Math.min(10, Math.max(1, Math.ceil((100 - rankPercentile) / 10)));
}

function rankPercentileFromOrdinal(
  rankOrdinal: number,
  cohortSize: number | null,
): number | null {
  if (cohortSize == null || cohortSize <= 0) return null;
  return (1 - (rankOrdinal - 1) / cohortSize) * 100;
}

async function resolveSectorSymbolSet(sectorEtf: string): Promise<Set<string>> {
  const upper = sectorEtf.trim().toUpperCase();
  if (!upper) return new Set();
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("symbols")
      .select("symbol")
      .eq("sector_etf", upper);
    if (error) {
      console.error(`[V3 DAL] Error fetching sector filter ${upper}:`, error);
      return new Set();
    }
    return new Set(
      (data ?? []).map((r) => (r as { symbol: string }).symbol).filter(Boolean),
    );
  } catch (error) {
    console.error(`[V3 DAL] Error fetching sector filter ${upper}:`, error);
    return new Set();
  }
}

/**
 * Full cross-section screen: read all ranked symbols at one teo, apply
 * percentile/decile/sector filters server-side, then return top `limit` rows.
 */
export async function fetchRankingsScreen(params: {
  metric: string;
  cohort: string;
  window: string;
  as_of?: string;
  min_percentile?: number;
  decile?: number;
  sector_filter?: string;
  limit?: number;
}): Promise<{
  teo: string | null;
  rows: TopRankingRow[];
  universe_size: number;
  matched_count: number;
}> {
  const {
    metric,
    cohort,
    window,
    as_of,
    min_percentile,
    decile,
    sector_filter,
    limit = 100,
  } = params;
  const cap = Math.min(500, Math.max(1, Math.floor(limit)));
  const prefix = `${window}_${cohort}_${metric}`;

  try {
    const snapshot = await readRankingsCrossSection(prefix, { teo: as_of });
    if (!snapshot.teo || snapshot.rows.length === 0) {
      return {
        teo: snapshot.teo,
        rows: [],
        universe_size: 0,
        matched_count: 0,
      };
    }

    const sectorSymbols = sector_filter
      ? await resolveSectorSymbolSet(sector_filter)
      : null;

    const filtered: {
      symbol: string;
      rank_ordinal: number;
      cohort_size: number | null;
      rank_percentile: number | null;
    }[] = [];

    for (const r of snapshot.rows) {
      if (sectorSymbols && !sectorSymbols.has(r.symbol)) continue;

      const rankPercentile = rankPercentileFromOrdinal(
        r.rank_ordinal,
        r.cohort_size,
      );
      if (rankPercentile == null) continue;

      if (min_percentile != null && rankPercentile < min_percentile) continue;

      if (decile != null) {
        const bucket = rankDecileFromPercentile(rankPercentile);
        if (bucket !== decile) continue;
      }

      filtered.push({
        symbol: r.symbol,
        rank_ordinal: r.rank_ordinal,
        cohort_size: r.cohort_size,
        rank_percentile: rankPercentile,
      });
    }

    filtered.sort((a, b) => a.rank_ordinal - b.rank_ordinal);
    const limited = filtered.slice(0, cap);

    const symbols = limited.map((r) => r.symbol);
    const tickerBySymbol = new Map<string, string>();
    if (symbols.length > 0) {
      const admin = createAdminClient();
      const { data: symRows } = await admin
        .from("symbols")
        .select("symbol, ticker")
        .in("symbol", symbols);
      for (const row of symRows ?? []) {
        tickerBySymbol.set(
          (row as { symbol: string; ticker: string }).symbol,
          (row as { symbol: string; ticker: string }).ticker,
        );
      }
    }

    const rows: TopRankingRow[] = limited.map((r) => ({
      symbol: r.symbol,
      ticker: tickerBySymbol.get(r.symbol) ?? r.symbol,
      rank_ordinal: r.rank_ordinal,
      cohort_size: r.cohort_size,
      rank_percentile: r.rank_percentile,
    }));

    return {
      teo: snapshot.teo,
      rows,
      universe_size: snapshot.rows.length,
      matched_count: filtered.length,
    };
  } catch (error) {
    console.error("[V3 DAL] Error fetching rankings screen:", error);
    return { teo: null, rows: [], universe_size: 0, matched_count: 0 };
  }
}

// ---------------------------------------------------------------------------
// Peer cohort (symbols + security_history_latest market_cap)
// ---------------------------------------------------------------------------

export type PeerGroupBy = "subsector_etf" | "sector_etf";

export interface PeerRow {
  ticker: string;
  company_name: string | null;
  market_cap: number | null;
  sector_etf: string | null;
  subsector_etf: string | null;
  symbol: string;
}

export interface PeersResult {
  target: PeerRow;
  group_by: PeerGroupBy;
  group_etf: string;
  peers: PeerRow[];
  warnings: string[];
}

/**
 * Resolve a ticker's sector/subsector peer cohort from ``symbols``, ordered
 * by ``security_history_latest.market_cap`` (desc). Prefers ``subsector_etf``
 * and falls back to ``sector_etf`` when the subsector cohort is too thin.
 */
export async function fetchPeersByTicker(params: {
  ticker: string;
  groupBy?: PeerGroupBy;
  limit?: number;
  minPeers?: number;
  excludeTarget?: boolean;
  refusals?: Map<string, TickerRefusal>;
}): Promise<PeersResult | null> {
  const ticker = params.ticker.trim().toUpperCase();
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
  const minPeers = params.minPeers ?? 3;
  const excludeTarget = params.excludeTarget !== false;
  const warnings: string[] = [];

  const targetRecord = await resolveSymbolByTicker(ticker, { refusals: params.refusals });
  if (!targetRecord) return null;

  const targetSummary = await fetchLatestSummary(targetRecord.symbol);
  const target: PeerRow = {
    ticker: targetRecord.ticker,
    company_name: targetRecord.name,
    market_cap: targetSummary?.metrics?.market_cap ?? null,
    sector_etf: targetRecord.sector_etf,
    subsector_etf: targetRecord.subsector_etf,
    symbol: targetRecord.symbol,
  };

  let groupBy: PeerGroupBy = params.groupBy ?? "subsector_etf";
  let groupEtf =
    groupBy === "subsector_etf"
      ? targetRecord.subsector_etf
      : targetRecord.sector_etf;

  if (!groupEtf && groupBy === "subsector_etf" && targetRecord.sector_etf) {
    groupBy = "sector_etf";
    groupEtf = targetRecord.sector_etf;
    warnings.push(
      `${ticker} has no subsector_etf; falling back to sector_etf=${groupEtf}`,
    );
  }
  if (!groupEtf) {
    warnings.push(
      `Cannot build peer group: ${ticker} has no ${groupBy} in symbols registry`,
    );
    return {
      target,
      group_by: groupBy,
      group_etf: "",
      peers: [],
      warnings,
    };
  }

  const fetchCohort = async (
    by: PeerGroupBy,
    etf: string,
  ): Promise<PeerRow[]> => {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("symbols")
      .select("symbol, ticker, name, sector_etf, subsector_etf")
      .eq(by, etf.toUpperCase())
      .limit(500);
    if (error) {
      console.error(`[V3 DAL] Error fetching peers for ${by}=${etf}:`, error);
      return [];
    }
    const rows = (data ?? []) as Array<{
      symbol: string;
      ticker: string;
      name: string | null;
      sector_etf: string | null;
      subsector_etf: string | null;
    }>;
    const symbols = rows.map((r) => r.symbol).filter(Boolean);
    const caps = await fetchBatchLatestSummary(symbols);
    const peers: PeerRow[] = rows
      .map((r) => ({
        ticker: String(r.ticker || "").toUpperCase(),
        company_name: r.name,
        market_cap: caps.get(r.symbol)?.metrics?.market_cap ?? null,
        sector_etf: r.sector_etf,
        subsector_etf: r.subsector_etf,
        symbol: r.symbol,
      }))
      .filter((r) => r.ticker);
    peers.sort((a, b) => (b.market_cap ?? -1) - (a.market_cap ?? -1));
    return peers;
  };

  let cohort = await fetchCohort(groupBy, groupEtf);
  let peers = excludeTarget
    ? cohort.filter((p) => p.ticker !== target.ticker)
    : cohort;

  if (peers.length < minPeers && groupBy === "subsector_etf" && targetRecord.sector_etf) {
    const broader = targetRecord.sector_etf;
    warnings.push(
      `Only ${peers.length} peers in ${groupEtf}; broadening to sector_etf=${broader}`,
    );
    groupBy = "sector_etf";
    groupEtf = broader;
    cohort = await fetchCohort(groupBy, groupEtf);
    peers = excludeTarget
      ? cohort.filter((p) => p.ticker !== target.ticker)
      : cohort;
  }

  if (peers.length < minPeers) {
    warnings.push(
      `Only ${peers.length} peers found for ${ticker} in ${groupEtf} (min_peers=${minPeers})`,
    );
  }

  return {
    target,
    group_by: groupBy,
    group_etf: groupEtf,
    peers: peers.slice(0, limit),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (identical to Risk_Models source)
// ---------------------------------------------------------------------------

export function pivotHistory(rows: SecurityHistoryRow[]): PivotedHistoryRow[] {
  const pivot = new Map<string, PivotedHistoryRow>();
  for (const row of rows) {
    if (!pivot.has(row.teo)) pivot.set(row.teo, { teo: row.teo });
    pivot.get(row.teo)![row.metric_key] = row.metric_value;
  }
  return Array.from(pivot.values()).sort((a, b) => a.teo.localeCompare(b.teo));
}

/** Most recent row after `pivotHistory` (pivoted rows are sorted ascending by `teo`). */
export function latestPivotedRow(pivoted: PivotedHistoryRow[]): PivotedHistoryRow | null {
  if (pivoted.length === 0) return null;
  return pivoted[pivoted.length - 1];
}

export function extractMetric(row: PivotedHistoryRow, key: V3MetricKey): number | null {
  const value = row[key];
  return typeof value === "number" ? value : null;
}
