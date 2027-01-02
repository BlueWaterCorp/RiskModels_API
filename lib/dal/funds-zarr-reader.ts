/**
 * Entity-side Zarr reader on GCS (funds + 13F filers).
 *
 * Per-entity stores live at:
 *   gs://{bucket}/{basePath}/bw_fund_id/{BW-FUND-...}/{ds_portfolio,ds_ph,ds_hr,ds_nav}.zarr
 *   gs://{bucket}/{basePath}/bw_filer_id/{BW-FILER-CIK...}/{ds_portfolio,ds_ph}.zarr
 *   gs://{bucket}/{basePath}/bw_synth_id/{BW-SYNTH-...}/{ds_portfolio,ds_ph}.zarr
 *
 * Default GCS prefix is `rm_api_data/ERM3_Funds` (env override:
 * `ZARR_FUNDS_GCS_PREFIX`). The bucket is shared with the stocks-side
 * `rm_api_data` per ARCHITECTURE_FUNDS_API.md §3.1.1; only the basePath
 * differs.
 *
 * Per-domain tree split (Funds_DAG #76): the writer moved filer and ETF
 * trees out of the shared `ERM3_Funds` root into their own roots
 * (`ERM3_Filers/bw_filer_id/…`, `ERM3_ETFs/bw_etf_id/…`) — benchmarks moved
 * to a reference tree as well (`ERM3_Reference/bw_bench_id/…`). The reader
 * follows via three optional overrides, each tried FIRST with an automatic
 * fallback to the shared `ZARR_FUNDS_GCS_PREFIX` tree — the dual-read
 * window that covers the gap between the writer's #76 config change and
 * the next full/nuclear run that actually publishes the new trees:
 *   - `ZARR_FILERS_GCS_PREFIX` — filers + synthetic composites (synths share
 *     the filer-family tree, as they did pre-split)
 *   - `ZARR_ETFS_GCS_PREFIX`   — ETF sponsor holdings
 *   - `ZARR_BENCH_GCS_PREFIX`  — benchmark/reference surfaces
 * Funds, cohort cells (portfolio_style/, equity_style_9box/) stay on the
 * shared prefix — the funds domain tree did not move.
 *
 * Folder-as-entity-key convention (BWMACRO/docs/13f_pipeline_plan.md §2):
 * dataset names are universal (ds_ph, ds_portfolio); the path prefix
 * (`bw_fund_id/` vs `bw_filer_id/`) discriminates entity kind. ds_nav is
 * fund-only by design (no NAV time series for filers). ds_hr exists for filers
 * when D.8.10 Phase 3 writes hedge sleeves (sparse — reader mirrors funds).
 *
 * Internal-only: never expose bucket names, gs:// URLs, or zarr paths in
 * thrown errors or API JSON.
 *
 * TODO(dedup): the GCS plumbing here (getGcs, GcsZarrStore, openZarrGroupAt,
 * readTeoStrings) is structurally identical to lib/dal/zarr-reader.ts.
 * Extract to lib/dal/zarr-gcs.ts as a follow-up — kept duplicated so the
 * stocks-side module stays untouched.
 */

import { readFile } from "node:fs/promises";
import { Storage, type Bucket } from "@google-cloud/storage";
import {
  get,
  KeyError,
  NodeNotFoundError,
  open,
  root,
  slice,
  tryWithConsolidated,
  UnicodeStringArray,
} from "zarrita";
import type { AbsolutePath, Readable } from "@zarrita/storage";
import type { Group } from "zarrita";

import { lookupBenchmarkAlias } from "@/lib/dal/benchmark-catalog";
import { lookupEtfTicker } from "@/lib/dal/etf-catalog";
import {
  applyScrubToFilerHoldings,
  applyScrubToHoldings,
  resolveSymIdsToTickers,
} from "@/lib/dal/symbols-batch";
import { resolveZarrGcsPrefix } from "@/lib/dal/zarr-release-slots";
import { isBenchLive } from "@/lib/benchmark-registry";
import {
  styleNameToSlug,
  styleSlugToName,
  styleSlugToPathComponent,
  type StyleCellName,
} from "@/lib/funds/style-slug";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  FundDataWithheldError,
  fundWithheldError,
  isBookHeld,
  isHedgeHeld,
  isNetWeightHeld,
  isReturnHeld,
  isStyleYearHeld,
  withholdFilerMonths,
  withholdFilerRows,
  withholdFundRows,
  withholdStyleRows,
} from "@/lib/funds/history-holds";
import {
  latestFiledColumn,
  totalBookColumn,
  type FundBookShape,
} from "@/lib/funds/long-short-guard";
import {
  compareHoldingsRank,
  summarizeVintages,
  type BookRepair,
  type VintageQuarter,
} from "@/lib/13f/filer-portfolio-quality";
import {
  getCache,
  setCache,
  CACHE_TTL,
  generateCacheKey,
  isSkippableCacheWarmPayload,
} from "@/lib/cache/redis";
import type { ActualHistoryLagBasis, ActualHistoryModel, DailyReturnsCube } from "@/lib/portfolio/actual-history";

// Fund/filer zarr + Supabase reads refresh weekly at most (13F filings
// quarterly, fund portfolios/NAV weekly, holdings-top quarterly) — see
// ARCHITECTURE_FUNDS_API.md. CACHE_TTL.HISTORICAL (24h) mirrors the TTL the
// funds/filer PDF snapshot routes already use for the same underlying data
// (`app/api/funds/snapshot.pdf/[bw_fund_id]/route.ts` et al.), so a cold cache
// self-heals within a day of any upstream backfill/correction instead of
// freezing stale data for the full refresh cadence.
const FUNDS_ZARR_CACHE_TTL = CACHE_TTL.HISTORICAL;

// ETF holdings and benchmark surfaces land daily (teo_frequency: "daily" —
// see the ETF/benchmark sections below), so the 24h TTL above would serve
// yesterday's snapshot all day. 1h keeps today's sponsor file visible within
// the hour.
const FUNDS_ZARR_DAILY_SURFACE_TTL = CACHE_TTL.DAILY;

// Empty results (missing zarr, unknown id, out-of-range window) are
// negative-cached briefly so repeat requests don't re-run GCS opens, while a
// fund's first-ever sync still appears within minutes — never reuse the full
// TTL for negatives.
const FUNDS_ZARR_NEGATIVE_TTL = CACHE_TTL.FREQUENT;

/** Sentinel stored for empty results — see `withZarrCache`. */
const EMPTY_SENTINEL = { __empty: true } as const;

/**
 * Shared get → compute → set wrapper for every cached reader in this file.
 *
 * - A `compute()` throw propagates and caches nothing, so transient
 *   GCS/Supabase failures are never pinned (see `readFloatSlice1d`'s error
 *   discrimination).
 * - Empty payloads (`null`, `[]` — per `isSkippableCacheWarmPayload`) are
 *   stored as a short-TTL sentinel and mapped back to `emptyValue` on read.
 * - `cacheable` lets a reader veto the write for a response it knows is
 *   suspect (e.g. a torn mid-sync Supabase read) while still returning it.
 * - Writes are fire-and-forget: the response never waits on Upstash.
 */
async function withZarrCache<T>(
  ck: string,
  compute: () => Promise<T>,
  opts: {
    /** Returned on a sentinel hit; the value shape `compute` uses for "nothing". */
    emptyValue: T;
    ttl?: number;
    cacheable?: (value: T) => boolean;
  },
): Promise<T> {
  const hit = await getCache<T | typeof EMPTY_SENTINEL>(ck);
  if (hit !== null && hit !== undefined) {
    return (hit as { __empty?: boolean }).__empty === true
      ? opts.emptyValue
      : (hit as T);
  }
  const value = await compute();
  if (isSkippableCacheWarmPayload(value)) {
    setCache(ck, EMPTY_SENTINEL, FUNDS_ZARR_NEGATIVE_TTL).catch(console.error);
  } else if (!opts.cacheable || opts.cacheable(value)) {
    setCache(ck, value, opts.ttl ?? FUNDS_ZARR_CACHE_TTL).catch(console.error);
  }
  return value;
}

let _storage: Storage | null = null;

function getGcs(): Storage {
  if (!_storage) {
    const raw = process.env.GCP_SERVICE_ACCOUNT_JSON?.trim();
    if (raw) {
      try {
        const credentials = JSON.parse(raw) as Record<string, unknown>;
        _storage = new Storage({ credentials });
      } catch {
        console.error("[funds-zarr] GCP_SERVICE_ACCOUNT_JSON parse failed");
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
    private readonly objectPrefix: string,
  ) {}

  async get(key: AbsolutePath): Promise<Uint8Array | undefined> {
    const rel = key.startsWith("/") ? key.slice(1) : key;
    const objectName = `${this.objectPrefix}/${rel}`.replace(/\/+/g, "/");
    try {
      const [buf] = await this.bucket.file(objectName).download();
      return new Uint8Array(buf);
    } catch (e: unknown) {
      const err = e as { code?: number };
      if (err?.code === 404) return undefined;
      console.error("[funds-zarr] storage read failed");
      throw new Error("Zarr read failed");
    }
  }
}

/**
 * Local filesystem mirror of the funds zarr tree (dev/tests only). When
 * `ZARR_FUNDS_LOCAL_ROOT` is set, all reads in this module resolve against
 * `${root}/${relativePath}` instead of GCS. Unset in production.
 */
class FsZarrStore {
  constructor(private readonly rootDir: string) {}

  async get(key: AbsolutePath): Promise<Uint8Array | undefined> {
    const rel = key.startsWith("/") ? key.slice(1) : key;
    try {
      const buf = await readFile(`${this.rootDir}/${rel}`);
      return new Uint8Array(buf);
    } catch (e: unknown) {
      const err = e as { code?: string };
      if (err?.code === "ENOENT" || err?.code === "EISDIR") return undefined;
      console.error("[funds-zarr] local read failed");
      throw new Error("Zarr read failed");
    }
  }
}

const FUNDS_ZARR_PREFIX_DEFAULT = "rm_api_data/ERM3_Funds";

function parseZarrPrefix(raw: string): { bucket: string; basePath: string } {
  const i = raw.indexOf("/");
  if (i <= 0) return { bucket: raw || "rm_api_data", basePath: "" };
  return { bucket: raw.slice(0, i), basePath: raw.slice(i + 1).replace(/\/$/, "") };
}

function parseFundsZarrPrefix(): { bucket: string; basePath: string } {
  return parseZarrPrefix(
    (process.env.ZARR_FUNDS_GCS_PREFIX ?? FUNDS_ZARR_PREFIX_DEFAULT).trim(),
  );
}

/**
 * Resolve the candidate GCS prefixes for a domain tree (Funds_DAG #76
 * split), most-preferred first: the per-domain override
 * (`domainEnv`, e.g. ZARR_FILERS_GCS_PREFIX → rm_api_data/ERM3_Filers) when
 * set and non-empty, then the shared `ZARR_FUNDS_GCS_PREFIX` (or its
 * default) as fallback.
 *
 * The fallback is the dual-read window: the writer cut over to per-domain
 * trees in #76 but publishes them only on the next full/nuclear run —
 * until then the moved trees don't exist in GCS and every read must land
 * on the old shared tree. Trying override-first then shared means reads
 * follow the split automatically once the writer publishes, and survive
 * the old tree's later retirement. Exported for tests.
 */
export function domainZarrPrefixCandidates(
  domainEnv: string,
): { bucket: string; basePath: string }[] {
  const shared = parseFundsZarrPrefix();
  const override = process.env[domainEnv]?.trim();
  if (!override) return [shared];
  const preferred = parseZarrPrefix(override);
  if (
    preferred.bucket === shared.bucket &&
    preferred.basePath === shared.basePath
  ) {
    return [shared];
  }
  return [preferred, shared];
}

async function openZarrGroupAtPrefix(
  relativePath: string,
  prefix: { bucket: string; basePath: string },
): Promise<Group<Readable> | null> {
  try {
    const fullPrefix = `${prefix.basePath}/${relativePath}`
      .replace(/\/+/g, "/")
      .replace(/^\//, "");
    const raw = new GcsZarrStore(getGcs().bucket(prefix.bucket), fullPrefix);
    const consolidated = await tryWithConsolidated(raw);
    const store = consolidated as unknown as Readable;
    return (await open.v2(root(store), { kind: "group" })) as Group<Readable>;
  } catch {
    return null;
  }
}

async function openZarrGroupAt(
  relativePath: string,
  domainEnv?: string,
): Promise<Group<Readable> | null> {
  const localRoot = process.env.ZARR_FUNDS_LOCAL_ROOT?.trim();
  if (localRoot) {
    try {
      const raw = new FsZarrStore(
        `${localRoot}/${relativePath}`.replace(/\/+/g, "/"),
      );
      const consolidated = await tryWithConsolidated(raw);
      const store = consolidated as unknown as Readable;
      return (await open.v2(root(store), { kind: "group" })) as Group<Readable>;
    } catch {
      console.error("[funds-zarr] open group failed");
      return null;
    }
  }
  // Domain-split reads (Funds_DAG #76): try the per-domain tree first, then
  // fall back to the shared tree — see domainZarrPrefixCandidates. The extra
  // attempt only fires while the moved tree is absent (a couple of 404s on
  // cache miss), and for entities that are genuinely missing either way.
  const candidates = domainEnv
    ? domainZarrPrefixCandidates(domainEnv)
    : [parseFundsZarrPrefix()];
  for (const prefix of candidates) {
    const grp = await openZarrGroupAtPrefix(relativePath, prefix);
    if (grp) return grp;
  }
  console.error("[funds-zarr] open group failed");
  return null;
}

async function openFundZarrGroup(
  bwFundId: string,
  basename: string,
): Promise<Group<Readable> | null> {
  return openZarrGroupAt(`bw_fund_id/${bwFundId}/${basename}`);
}

/**
 * Synthetic composite entities (`BW-SYNTH-*`) live under `bw_synth_id/` with
 * the same per-entity dataset schemas as filers. The filer readers below are
 * polymorphic over both families via this id-prefix dispatch.
 */
export function isSyntheticEntityId(id: string): boolean {
  return id.startsWith("BW-SYNTH-");
}

async function openFilerZarrGroup(
  bwFilerId: string,
  basename: string,
): Promise<Group<Readable> | null> {
  const family = isSyntheticEntityId(bwFilerId) ? "bw_synth_id" : "bw_filer_id";
  // Filers domain tree (Funds_DAG #76): ERM3_Filers/… when
  // ZARR_FILERS_GCS_PREFIX is set, else the shared funds prefix.
  return openZarrGroupAt(
    `${family}/${bwFilerId}/${basename}`,
    "ZARR_FILERS_GCS_PREFIX",
  );
}

/** Per-cell stores: portfolio_style/{Cell_Name}/... and equity_style_9box/{Cell_Name}/... */
async function openCohortZarrGroup(
  kind: "portfolio_style" | "equity_style_9box",
  pathComponent: string,
  basename: string,
): Promise<Group<Readable> | null> {
  return openZarrGroupAt(`${kind}/${pathComponent}/${basename}`);
}

/** NaT sentinel for numpy datetime64 stored as int64. */
const DATETIME64_NAT = -9223372036854775808n;

const _CF_UNIT_MS: Record<string, number> = {
  days: 86_400_000,
  hours: 3_600_000,
  minutes: 60_000,
  seconds: 1_000,
  milliseconds: 1,
  microseconds: 1e-3,
  nanoseconds: 1e-6,
};

/**
 * Decode a numeric array of CF-encoded datetimes (`units: "<unit> since <date>"`,
 * the standard xarray/zarr encoding) — or, when there's no CF `units` attr, a raw
 * int64-nanoseconds-since-epoch array (numpy `datetime64[ns]`) — into ISO date
 * strings; NaT → "".
 *
 * Works for whatever numeric typed array zarrita hands back for the dtype: `<i8`
 * may surface as `BigInt64Array`, but some codecs/paths surface `Float64Array`/
 * `Int32Array`. The CF branch is tried regardless of typed-array kind — the
 * earlier "CF only if BigInt64Array" logic mis-decoded a `<i8` CF array surfaced
 * as a non-BigInt array to 1970-01-01.
 */
function decodeCfOrNsDates(
  d: unknown,
  attrs: Record<string, unknown>,
): string[] | null {
  const iso = decodeIsoDateStrings(d);
  if (iso !== undefined) return iso;
  if (!ArrayBuffer.isView(d) || d instanceof Uint8Array) return null;
  const entries: { v: number; nat: boolean }[] =
    d instanceof BigInt64Array
      ? Array.from(d, (raw) => ({ v: Number(raw), nat: raw === DATETIME64_NAT }))
      : Array.from(d as unknown as ArrayLike<number>, (raw) => ({
          v: Number(raw),
          nat: !Number.isFinite(Number(raw)),
        }));

  const units = typeof attrs.units === "string" ? attrs.units : "";
  const cf = units.match(
    /^(days|hours|minutes|seconds|milliseconds|microseconds|nanoseconds) since (\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?/i,
  );

  const toIso = (ms: number, nat: boolean): string => {
    if (nat || !Number.isFinite(ms)) return "";
    const dt = new Date(ms);
    return Number.isFinite(dt.getTime()) ? dt.toISOString().slice(0, 10) : "";
  };

  if (cf) {
    const unitMs = _CF_UNIT_MS[cf[1].toLowerCase()] ?? 86_400_000;
    const baseMs = Date.parse(`${cf[2]}T${cf[3] ?? "00:00:00"}Z`);
    if (!Number.isFinite(baseMs)) return null;
    return entries.map(({ v, nat }) => toIso(baseMs + v * unitMs, nat || !Number.isFinite(v)));
  }
  // no CF units → assume int64 nanoseconds since epoch
  return entries.map(({ v, nat }) => toIso(v / 1_000_000, nat || !Number.isFinite(v)));
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Decode a string-typed date array (zarr `<U…` → zarrita `UnicodeStringArray`,
 * or a plain string array) of ISO dates. Funds_DAG writes `ds_nav.zarr` `teo`
 * this way by design (DATA_MODEL_AND_MASTER_SPEC: "datetime64[ns] everywhere
 * except ds_nav.zarr"). Each value is trimmed to its first 10 characters, so a
 * `T00:00:00` suffix still compares correctly in the lexicographic window
 * loops; an empty value or `NaT` becomes "".
 *
 * Returns `undefined` when `d` is not string data (the caller tries numeric
 * decoding), and `null` when any value is not an ISO date — an undecodable
 * column, never a guessed date.
 */
function decodeIsoDateStrings(d: unknown): string[] | null | undefined {
  let raw: string[];
  if (d instanceof UnicodeStringArray) {
    raw = [];
    for (let i = 0; i < d.length; i++) raw.push(String(d.get(i)));
  } else if (Array.isArray(d) && d.every((v) => typeof v === "string")) {
    raw = d as string[];
  } else {
    return undefined;
  }
  const out: string[] = [];
  for (const v of raw) {
    const s = v.trim();
    if (s === "" || s === "NaT") {
      out.push("");
      continue;
    }
    const day = s.slice(0, 10);
    if (!ISO_DAY.test(day)) return null;
    out.push(day);
  }
  return out;
}

/**
 * A store's `teo` exists but cannot be decoded into dates. Distinct from an
 * absent store (empty result) and from a transport failure (rethrown as is),
 * so callers can report it instead of serving an empty series as if the
 * fund had no data. `withZarrCache` caches nothing on throw.
 */
export class ZarrDateDecodeError extends Error {
  constructor(readonly store: string, readonly varName: string) {
    super(`undecodable ${varName} in ${store}`);
    this.name = "ZarrDateDecodeError";
  }
}

/**
 * Strict `teo` read: null when the variable is absent, ISO strings when it
 * decodes, `ZarrDateDecodeError` when it exists but does not decode, and the
 * original error for anything else (transport). Used where an empty result
 * would be served to clients as "no data".
 */
async function readTeoStringsStrict(
  grp: Group<Readable>,
  store: string,
): Promise<string[] | null> {
  let data: unknown;
  let attrs: Record<string, unknown>;
  try {
    const arr = await open.v2(grp.resolve("teo"), { kind: "array" });
    const ch = await get(arr, null);
    data = ch?.data;
    attrs = (arr.attrs ?? {}) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return null;
    throw err;
  }
  const out = decodeCfOrNsDates(data, attrs);
  if (out === null) throw new ZarrDateDecodeError(store, "teo");
  return out;
}

/** Read a 1-D datetime variable (`teo`, `availability_date`, …) as ISO date strings. */
async function readDatetimeVarStrings(
  grp: Group<Readable>,
  varName: string,
): Promise<string[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, null);
    return decodeCfOrNsDates(ch?.data, (arr.attrs ?? {}) as Record<string, unknown>);
  } catch {
    return null;
  }
}

async function readTeoStrings(
  grp: Group<Readable>,
): Promise<string[] | null> {
  return readDatetimeVarStrings(grp, "teo");
}

async function readFloatSlice1d(
  grp: Group<Readable>,
  varName: string,
  t0: number,
  t1: number,
): Promise<(number | null)[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [slice(t0, t1)]);
    const d = ch?.data;
    if (d instanceof Float32Array || d instanceof Float64Array) {
      return Array.from(d, (x) => (Number.isFinite(x) ? x : null));
    }
    if (d instanceof Int32Array || d instanceof Int16Array || d instanceof Int8Array) {
      return Array.from(d, (x) => x);
    }
    if (d instanceof BigInt64Array) {
      return Array.from(d, (v) => Number(v));
    }
    return null;
  } catch (err) {
    // A variable genuinely absent from this store (older writer versions)
    // reads as null and its column stays null. Anything else is a transport
    // failure — rethrow so the request fails instead of building (and
    // caching) a null-filled series; withZarrCache caches nothing on throw.
    if (err instanceof NodeNotFoundError || err instanceof KeyError) {
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Public reads
// ---------------------------------------------------------------------------

/** One row of the per-fund portfolio time series — keys mirror the zarr data_vars. */
export interface FundPortfolioRow {
  teo: string;
  /** The month's figures are withheld (null) while they are being rebuilt. */
  withheld?: true;
  portfolio_gross_return: number | null;
  portfolio_market_return: number | null;
  portfolio_sector_return: number | null;
  portfolio_subsector_return: number | null;
  /** v4 cascade (D.8.38): size+value style increment, diagnostic. */
  portfolio_style_return: number | null;
  /** v4 cascade (D.8.38): stock-specific residual, net of style. */
  portfolio_idiosyncratic_return: number | null;
  identity_residual: number | null;
  weight_sum: number | null;
  n_holdings_active: number | null;
  effective_n: number | null;
  top10_weight_sum: number | null;
}

export interface FundPortfolioOptions {
  /** Inclusive lower bound, YYYY-MM-DD. Trims teos before this date. */
  startDate?: string;
  /** Inclusive upper bound, YYYY-MM-DD. Trims teos after this date. */
  endDate?: string;
}

const PORTFOLIO_VARS = [
  "portfolio_gross_return",
  "portfolio_market_return",
  "portfolio_sector_return",
  "portfolio_subsector_return",
  "portfolio_style_return",
  "portfolio_idiosyncratic_return",
  "identity_residual",
  "weight_sum",
  "n_holdings_active",
  "effective_n",
  "top10_weight_sum",
] as const;

/**
 * Read the per-fund portfolio time series from GCS.
 * Returns [] when the fund has no zarr or no overlap with the date window.
 */
function cacheKeyForFundPortfolioSeries(
  bwFundId: string,
  options: FundPortfolioOptions,
  dataset: string,
): string {
  return generateCacheKey("funds_zarr", `fund_portfolio:${dataset}`, {
    fund: bwFundId,
    start: options.startDate ?? "",
    end: options.endDate ?? "",
  });
}

export async function readFundPortfolioSeries(
  bwFundId: string,
  options: FundPortfolioOptions = {},
  dataset = "ds_portfolio.zarr",
): Promise<FundPortfolioRow[]> {
  const ck = cacheKeyForFundPortfolioSeries(bwFundId, options, dataset);
  const rows = await withZarrCache(
    ck,
    () => computeFundPortfolioSeries(bwFundId, options, dataset),
    { emptyValue: [] },
  );
  return withholdFundRows(bwFundId, rows, dataset === "ds_portfolio.zarr");
}

async function computeFundPortfolioSeries(
  bwFundId: string,
  options: FundPortfolioOptions,
  dataset: string,
): Promise<FundPortfolioRow[]> {
  const grp = await openFundZarrGroup(bwFundId, dataset);
  if (!grp) return [];

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return [];

  // Apply inclusive date range. Teos are sorted month-ends (YYYY-MM-DD).
  let t0 = 0;
  let t1 = teos.length;
  if (options.startDate) {
    while (t0 < t1 && teos[t0]! < options.startDate) t0++;
  }
  if (options.endDate) {
    while (t1 > t0 && teos[t1 - 1]! > options.endDate) t1--;
  }
  if (t0 >= t1) return [];

  // Read each var's [t0, t1) slice in parallel. Per-fund ds_portfolio.zarr is
  // tiny (one chunk per var, T ≤ ~250), so this is one chunk fetch per var.
  const series = await Promise.all(
    PORTFOLIO_VARS.map(async (varName) => ({
      name: varName,
      data: await readFloatSlice1d(grp, varName, t0, t1),
    })),
  );

  const rows: FundPortfolioRow[] = [];
  for (let i = 0; i < t1 - t0; i++) {
    const row: Record<string, unknown> = { teo: teos[t0 + i]! };
    for (const s of series) {
      row[s.name] = s.data?.[i] ?? null;
    }
    rows.push(row as unknown as FundPortfolioRow);
  }
  return rows;
}

/**
 * Daily-resolution portfolio decomposition — same layout/vars as the monthly
 * series but from `ds_portfolio_daily.zarr` (Funds_DAG). Powers the native
 * cumulative strip at a smooth resolution; kept separate from the monthly
 * `portfolio_history` so the period-window attribution (which counts rows)
 * stays month-based.
 *
 * Thin pass-through — `readFundPortfolioSeries` already caches per-`dataset`,
 * so this dataset variant is covered by that same cache without a second
 * caching layer here.
 */
export function readFundPortfolioDailySeries(
  bwFundId: string,
  options: FundPortfolioOptions = {},
): Promise<FundPortfolioRow[]> {
  return readFundPortfolioSeries(bwFundId, options, "ds_portfolio_daily.zarr");
}

// ---------------------------------------------------------------------------
// Daily returns cube — ds_fund_returns_daily.zarr / ds_filer_returns_daily.zarr
// dims (teo, lag_basis); the report_date column is the period-of-report clock.
// ---------------------------------------------------------------------------

const DAILY_CUBE_FLOAT_VARS = [
  "gross_return",
  "l1_market",
  "l2_sector",
  "l3_subsector",
  "l3_residual",
  "style_return",
  "weight_coverage",
  "mapping_coverage",
] as const;

/** One lag_basis column of a (teo, lag_basis) float var; null when the var is absent. */
async function readFloatColumn2d(
  grp: Group<Readable>,
  varName: string,
  col: number,
): Promise<(number | null)[] | null> {
  try {
    const arr = await open.v2(grp.resolve(varName), { kind: "array" });
    const ch = await get(arr, [null, col]);
    const d = ch?.data;
    if (d instanceof Float32Array || d instanceof Float64Array) {
      return Array.from(d, (x) => (Number.isFinite(x) ? x : null));
    }
    return null;
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return null;
    throw err;
  }
}

/** One lag_basis column of a (teo, lag_basis) datetime var as ISO strings ("" = NaT). */
async function readDateColumn2d(
  grp: Group<Readable>,
  varName: string,
  col: number,
): Promise<string[] | null> {
  try {
    const arr = await open.v2(grp.resolve(varName), { kind: "array" });
    const ch = await get(arr, [null, col]);
    return decodeCfOrNsDates(ch?.data, (arr.attrs ?? {}) as Record<string, unknown>);
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return null;
    throw err;
  }
}

/**
 * The report_date (period-of-report) column of an entity's daily returns cube.
 * Null when the store is not published, has no teos, or carries no
 * `report_date` lag basis. Filers read `bw_filer_id/…/ds_filer_returns_daily.zarr`;
 * funds read `bw_fund_id/…/ds_fund_returns_daily.zarr`.
 */
export async function readDailyReturnsCube(
  subject: "fund" | "filer",
  id: string,
  lagBasis: ActualHistoryLagBasis = "report_date",
): Promise<DailyReturnsCube | null> {
  const ck = generateCacheKey("funds_zarr", `daily_returns_cube_v2:${lagBasis}`, { subject, id });
  const cube = await withZarrCache(ck, () => computeDailyReturnsCube(subject, id, lagBasis), { emptyValue: null });
  return cube && withholdCube(subject, id, cube, lagBasis);
}

/**
 * Null the legs of an entity's withheld sessions; `withheld` marks those that had a return. A fund's coverage goes with
 * them; a filer's stays, because the coverage rule is applied to it.
 */
function withholdCube(subject: "fund" | "filer", id: string, cube: DailyReturnsCube, lagBasis: ActualHistoryLagBasis): DailyReturnsCube {
  const held = cube.teo.map((t) => isReturnHeld(id, t, lagBasis));
  if (!held.includes(true)) return cube;
  const mask = (v: (number | null)[]) => v.map((x, i) => (held[i] ? null : x));
  return {
    ...cube,
    gross_return: mask(cube.gross_return),
    l1_market: mask(cube.l1_market),
    l2_sector: mask(cube.l2_sector),
    l3_subsector: mask(cube.l3_subsector),
    l3_residual: mask(cube.l3_residual),
    style_return: cube.style_return && mask(cube.style_return),
    weight_coverage: subject === "fund" ? cube.weight_coverage && mask(cube.weight_coverage) : cube.weight_coverage,
    withheld: held.map((h, i) => h && cube.gross_return[i] != null),
  };
}

function attrString(a: Record<string, unknown>, key: string): string | null {
  const v = a[key];
  return typeof v === "string" && v.trim() !== "" ? v : v === undefined || v === null ? null : String(v);
}

/**
 * Model provenance from the daily store's attributes. The fingerprints are
 * `|`-joined strings (`<path>|<timestamp>|adjusted`, `<n teos>|<last teo>`);
 * only the timestamp part is served (the path is writer-side).
 */
function dailyCubeModel(a: Record<string, unknown>): ActualHistoryModel {
  const afterBar = (key: string) =>
    attrString(a, key)?.split("|").find((part) => /^\d{4}-\d{2}-\d{2}/.test(part)) ?? null;
  const holdings = afterBar("source_fingerprint");
  return {
    store_schema_version: attrString(a, "schema_version"),
    cascade_basis: attrString(a, "cascade_basis"),
    erm3_source_as_of: afterBar("erm3_source_fingerprint"),
    holdings_through: holdings ? holdings.slice(0, 10) : null,
    weighting: attrString(a, "weighting"),
    unpriced: attrString(a, "unpriced"),
  };
}

async function computeDailyReturnsCube(
  subject: "fund" | "filer",
  id: string,
  lagBasis: ActualHistoryLagBasis,
): Promise<DailyReturnsCube | null> {
  const grp =
    subject === "fund"
      ? await openFundZarrGroup(id, "ds_fund_returns_daily.zarr")
      : await openFilerZarrGroup(id, "ds_filer_returns_daily.zarr");
  if (!grp) return null;
  const [teo, bases] = await Promise.all([readTeoStrings(grp), readStringVarStrings(grp, "lag_basis")]);
  if (!teo || teo.length === 0 || !bases) return null;
  const col = bases.indexOf(lagBasis);
  if (col < 0) return null;

  const [floats, holdingReportDate] = await Promise.all([
    Promise.all(DAILY_CUBE_FLOAT_VARS.map((v) => readFloatColumn2d(grp, v, col))),
    subject === "filer" ? readDateColumn2d(grp, "holding_report_date", col) : Promise.resolve(null),
  ]);
  const byName = Object.fromEntries(
    DAILY_CUBE_FLOAT_VARS.map((v, i) => [v, floats[i]]),
  ) as Record<(typeof DAILY_CUBE_FLOAT_VARS)[number], (number | null)[] | null>;
  const { gross_return, l1_market, l2_sector, l3_subsector, l3_residual } = byName;
  if (!gross_return || !l1_market || !l2_sector || !l3_subsector || !l3_residual) return null;
  return {
    teo,
    gross_return,
    l1_market,
    l2_sector,
    l3_subsector,
    l3_residual,
    // The fund store keeps style out of l3_residual; the filer store's
    // l3_residual already includes it (its style_return is a split of it).
    style_return: subject === "fund" ? byName.style_return : null,
    weight_coverage: byName.weight_coverage,
    mapping_coverage: subject === "filer" ? byName.mapping_coverage : null,
    holding_report_date: holdingReportDate,
    model: dailyCubeModel((grp.attrs ?? {}) as Record<string, unknown>),
  };
}

// ---------------------------------------------------------------------------
// NAV — ds_nav.zarr (per-fund yfinance NAV time series)
//
// Layout: coords (teo,); data_vars nav_close (teo,) and nav_return_monthly
// (teo,). Produced by Funds_DAG's fund_nav_zarr v3 asset, which pulls daily
// NAV by ticker_primary and resamples to month-end. Replaces the legacy
// step_1b factset_fund_id-keyed multi-fund yf_nav_returns zarr at the API // licensed-id-ok: comment names a legacy upstream key that this layer replaces; no FactSet ID exposed
// surface — the API only ever sees bw_fund_id-keyed per-fund layouts.
// ---------------------------------------------------------------------------

export interface FundNavRow {
  teo: string;
  nav_close: number | null;
  nav_return_monthly: number | null;
}

const NAV_VARS = ["nav_close", "nav_return_monthly"] as const;

/**
 * Read the per-fund NAV time series from GCS.
 * Returns [] when the fund has no zarr or no overlap with the date window.
 */
export async function readFundNavSeries(
  bwFundId: string,
  options: FundPortfolioOptions = {},
): Promise<FundNavRow[]> {
  const ck = generateCacheKey("funds_zarr", "fund_nav", {
    fund: bwFundId,
    start: options.startDate ?? "",
    end: options.endDate ?? "",
  });
  return withZarrCache(ck, () => computeFundNavSeries(bwFundId, options), {
    emptyValue: [],
  });
}

async function computeFundNavSeries(
  bwFundId: string,
  options: FundPortfolioOptions,
): Promise<FundNavRow[]> {
  const grp = await openFundZarrGroup(bwFundId, "ds_nav.zarr");
  if (!grp) return [];

  const teos = await readTeoStringsStrict(grp, "ds_nav.zarr");
  if (!teos || teos.length === 0) return [];

  let t0 = 0;
  let t1 = teos.length;
  if (options.startDate) {
    while (t0 < t1 && teos[t0]! < options.startDate) t0++;
  }
  if (options.endDate) {
    while (t1 > t0 && teos[t1 - 1]! > options.endDate) t1--;
  }
  if (t0 >= t1) return [];

  const series = await Promise.all(
    NAV_VARS.map(async (varName) => ({
      name: varName,
      data: await readFloatSlice1d(grp, varName, t0, t1),
    })),
  );

  const rows: FundNavRow[] = [];
  for (let i = 0; i < t1 - t0; i++) {
    const row: Record<string, unknown> = { teo: teos[t0 + i]! };
    for (const s of series) {
      row[s.name] = s.data?.[i] ?? null;
    }
    rows.push(row as unknown as FundNavRow);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Holdings — ds_ph.zarr (Slice 5)
//
// Layout: coords (symbol = bw_sym_id, teo); data_vars adj_mv (symbol, teo),
// has_new_data (symbol, teo), aum_reported (teo,), aum_erm3 (teo,).
// We surface top-N at the latest teo only — full panel stays GCS-only.
// ---------------------------------------------------------------------------

/**
 * Read a 1-D string variable or coord (`symbol`, `accession_number`,
 * `filing_type`, …) as trimmed strings. Returns null when the variable is
 * absent or isn't a string array — callers treat that as "writer hasn't
 * published this coord yet" rather than an error.
 */
async function readStringVarStrings(
  grp: Group<Readable>,
  varName: string,
): Promise<string[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, null);
    const d = ch?.data;
    if (d instanceof UnicodeStringArray) {
      const out: string[] = [];
      for (let i = 0; i < d.length; i++) out.push(String(d.get(i)).trim());
      return out;
    }
    if (Array.isArray(d)) {
      return d.map((v) => String(v).trim());
    }
    return null;
  } catch {
    return null;
  }
}

async function readSymbolStrings(
  grp: Group<Readable>,
): Promise<string[] | null> {
  return readStringVarStrings(grp, "symbol");
}

/** Read all symbols at a single teo for a (symbol, teo) float var. */
async function readFloatAtTeo(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
  nSymbols: number,
): Promise<(number | null)[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [slice(0, nSymbols), teoIdx]);
    const d = ch?.data;
    if (d instanceof Float32Array || d instanceof Float64Array) {
      return Array.from(d, (x) => (Number.isFinite(x) ? x : null));
    }
    return null;
  } catch {
    return null;
  }
}

/** Read one numeric/bool column from a (symbol, teo) variable. */
async function readNumericAtTeo(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
  nSymbols: number,
): Promise<(number | null)[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [slice(0, nSymbols), teoIdx]);
    return decodeNumericCells(ch?.data);
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return null;
    throw err;
  }
}

/** Decode numeric typed arrays and zarrita's indexable boolean array. */
export function decodeNumericCells(data: unknown): (number | null)[] | null {
  if (data == null) return null;
  const length = (data as { length?: unknown }).length;
  const getter = (data as { get?: (idx: number) => unknown }).get;
  if (
    typeof length !== "number" ||
    (!ArrayBuffer.isView(data) && typeof getter !== "function")
  ) {
    return null;
  }
  const out: (number | null)[] = [];
  for (let i = 0; i < length; i++) {
    const raw = typeof getter === "function"
      ? getter.call(data, i)
      : (data as ArrayLike<number | bigint>)[i];
    const value = Number(raw);
    out.push(Number.isFinite(value) ? value : null);
  }
  return out;
}

/** Store code for filing-date provenance: 1 exact, 2 approximate. */
export function decodeFundFilingDateSource(raw: number | null | undefined): "exact" | "approx" | null {
  if (raw === 1) return "exact";
  if (raw === 2) return "approx";
  return null;
}

/** Read a single scalar from a 1-D (teo,) variable via a length-1 slice. */
async function readScalarAtTeo(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
): Promise<number | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [slice(teoIdx, teoIdx + 1)]);
    const d = ch?.data;
    if (d instanceof Float32Array || d instanceof Float64Array) {
      const v = d[0];
      return v != null && Number.isFinite(v) ? v : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Read one numeric scalar from an optional 1-D (teo,) variable. */
async function readOptionalNumericScalarAtTeo(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
): Promise<number | null | undefined> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [slice(teoIdx, teoIdx + 1)]);
    return decodeNumericCells(ch?.data)?.[0] ?? null;
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return undefined;
    throw err;
  }
}

export function resolveFundBookRowsAtTeo(
  variableValue: number | null | undefined,
  rawAttr: unknown,
  teoIdx: number,
  teo: string,
): number | null {
  if (variableValue !== undefined) return variableValue;
  const attrValue = Array.isArray(rawAttr)
    ? rawAttr[teoIdx]
    : rawAttr && typeof rawAttr === "object"
      ? (rawAttr as Record<string, unknown>)[teo]
      : rawAttr;
  const numericValue = attrValue == null ? null : Number(attrValue);
  return numericValue != null && Number.isFinite(numericValue) ? numericValue : null;
}

export interface FundHolding {
  bw_sym_id: string;
  adj_mv: number;
  /** Fraction of `aum_erm3` (post-universe-filter denominator). Null when AUM is null/0. */
  weight: number | null;
  // Read-time enrichment (enrich-fund-holdings.ts) — best-effort joins from
  // security_history_latest (L3 ER) + symbols (display labels). Absent on a miss.
  ticker?: string | null;
  name?: string | null;
  /** ETF identities behind the orthogonal industry sleeves. */
  sector_etf?: string | null;
  subsector_etf?: string | null;
  l3_market_er?: number | null;
  l3_sector_er?: number | null;
  l3_subsector_er?: number | null;
  l3_residual_er?: number | null;
  /** Share-class projection disclosure (G.100) — see `FilerHolding.modelled_as`. */
  modelled_as?: {
    security_id: string;
    ticker: string | null;
    requested_class: string | null;
    modelled_class: string | null;
  } | null;
}

export interface FundHoldingsSnapshot {
  teo: string;
  aum_reported: number | null;
  aum_erm3: number | null;
  n_holdings_returned: number;
  n_total_holdings: number;
  holdings: FundHolding[];
  /** Count share of returned database rows with a finite holding value. */
  holding_value_coverage?: number;
  data_quality_flags?: string[];
}

export function normalizeFallbackHoldingRows(rows: Array<{
  symbol: unknown;
  market_value_usd: unknown;
  weight: unknown;
}>): {
  holdings: FundHolding[];
  holding_value_coverage: number;
  data_quality_flags: string[];
} {
  const holdings: FundHolding[] = rows.flatMap((row) => {
    const rawMarketValue = row.market_value_usd;
    if (rawMarketValue == null || rawMarketValue === "") return [];
    const marketValue = Number(rawMarketValue);
    if (!Number.isFinite(marketValue)) return [];
    const rawWeight = row.weight;
    const parsedWeight = rawWeight == null || rawWeight === "" ? null : Number(rawWeight);
    return [{
      bw_sym_id: String(row.symbol),
      adj_mv: marketValue,
      weight: parsedWeight != null && Number.isFinite(parsedWeight) ? parsedWeight : null,
    }];
  });
  const holdingValueCoverage = rows.length > 0 ? holdings.length / rows.length : 0;
  return {
    holdings,
    holding_value_coverage: holdingValueCoverage,
    data_quality_flags: holdingValueCoverage < 1 ? ["holding_value_coverage_incomplete"] : [],
  };
}

/**
 * Top-N current holdings at the latest teo for a fund. Default n=25.
 * Returns null when the fund has no zarr or no positive holdings.
 */
export async function readFundHoldingsTopN(
  bwFundId: string,
  n = 25,
): Promise<FundHoldingsSnapshot | null> {
  // Source: the pre-computed `fund_holdings_top` Supabase table (top-25/fund,
  // `weight` = adj_mv/aum_erm3 already computed, ordered by `rank`). No zarr
  // read / no request-time compute. l3_*_er + ticker are joined separately at
  // read-time by enrich-fund-holdings.ts (l3 refreshes daily, holdings quarterly).
  const safeN = Math.min(Math.max(n, 1), 1000);
  const ck = generateCacheKey("funds_zarr", "fund_holdings_top", {
    fund: bwFundId,
    n: safeN,
  });
  // The Funds_DAG sync writer bursts upserts over ~25s; a request landing
  // mid-burst can see rows mixing report periods. Serve only the rank-1
  // period's rows and veto the cache write so the next request re-reads a
  // settled table instead of pinning the torn snapshot for the full TTL.
  let torn = false;
  const snapshot = await withZarrCache<FundHoldingsSnapshot | null>(
    ck,
    async () => {
      const admin = createAdminClient();
      const { data: rows, error } = await admin
        .from("fund_holdings_top")
        .select(
          "symbol, rank, weight, market_value_usd, n_holdings_total, report_date",
        )
        .eq("bw_fund_id", bwFundId)
        .order("rank", { ascending: true })
        .limit(safeN);
      if (error || !rows || rows.length === 0) return null;

      const first = rows[0]!;
      const teo = String(first.report_date);
      torn = rows.some((r) => String(r.report_date) !== teo);
      const coherent = torn
        ? rows.filter((r) => String(r.report_date) === teo)
        : rows;
      const nTotal = Number(first.n_holdings_total ?? coherent.length);
      const normalized = normalizeFallbackHoldingRows(coherent);

      return {
        teo,
        // aum lives on funds_latest (used for metrics); holdings weights are
        // pre-computed, so the snapshot doesn't need aum echoed here.
        aum_reported: null,
        aum_erm3: null,
        n_holdings_returned: normalized.holdings.length,
        n_total_holdings: nTotal,
        holdings: normalized.holdings,
        holding_value_coverage: normalized.holding_value_coverage,
        data_quality_flags: normalized.data_quality_flags,
      };
    },
    { emptyValue: null, cacheable: () => !torn },
  );
  if (!snapshot) return null;
  if (isBookHeld(bwFundId, snapshot.teo)) throw new FundDataWithheldError();
  // Scrub outside the cache boundary: a transiently degraded scrub (Supabase
  // blip → BW-RESTRICTED fallback) then affects one response, not the cached
  // copy, and newly resolved ids propagate on the next request.
  return {
    ...snapshot,
    holdings: await applyScrubToHoldings(snapshot.holdings),
  };
}

/**
 * Long/short totals of a fund's full book (USD; short_mv is negative), and
 * the same four as a fraction of filed net assets (null when the filing has
 * no net-assets figure).
 */
export interface FundBookSummary {
  n_long: number;
  n_short: number;
  long_mv: number;
  short_mv: number;
  net_mv: number;
  gross_mv: number;
  long_pct_nav: number | null;
  short_pct_nav: number | null;
  net_pct_nav: number | null;
  gross_pct_nav: number | null;
}

/**
 * How much of the filed book the response covers. Small caps outside the
 * symbol registry come back without a ticker; filed positions the identity
 * gate could not match to a security are not in the book at all.
 */
export interface FundBookCoverage {
  n_positions: number;
  n_with_ticker: number;
  /** Share of `book.gross_mv` in positions that have a ticker (0–1). */
  gross_with_ticker: number;
  /** Net (signed) adj_mv of filed positions not matched to any security; absent from `holdings`. */
  unmatched_mv: number | null;
}

export type FundHoldingsTimeBasis = "report_date" | "available_date";

interface FundHoldingsTeoSelection {
  teos: string[];
  filingDates: string[] | null;
  aumReported: (number | null)[] | null;
  aumErm3: (number | null)[] | null;
  asOf?: string;
  timeBasis: FundHoldingsTimeBasis;
  hasNewDataAt: (teoIdx: number) => Promise<boolean>;
}

/**
 * Choose the legal holdings column for a latest or point-in-time read.
 * Latest reads deliberately retain the pre-PIT AUM-stamp rule. Historical
 * report-date reads require a real filing cell; availability reads use the
 * filing timestamp and never fall forward when no eligible column exists.
 */
export async function selectFundHoldingsTeoIndex(
  input: FundHoldingsTeoSelection,
): Promise<number> {
  const { teos, filingDates, aumReported, aumErm3, asOf, timeBasis, hasNewDataAt } = input;
  if (teos.length === 0) return -1;

  if (!asOf) {
    for (let i = teos.length - 1; i >= 0; i--) {
      if (aumReported?.[i] != null || aumErm3?.[i] != null) return i;
    }
    // Preserve the old reader's last-column fallback when neither AUM vector
    // has a populated value.
    return teos.length - 1;
  }

  if (timeBasis === "available_date") {
    for (let i = teos.length - 1; i >= 0; i--) {
      const filed = filingDates?.[i];
      if (filed && filed <= asOf) return i;
    }
    return -1;
  }

  for (let i = teos.length - 1; i >= 0; i--) {
    if (teos[i]! <= asOf && (await hasNewDataAt(i))) return i;
  }
  return -1;
}

export interface FundHoldingsBook extends FundHoldingsSnapshot {
  /** Selection axis used for this response. */
  time_basis?: FundHoldingsTimeBasis;
  /** Report date of the selected filing; equal to `teo`. */
  report_date?: string;
  /** SEC filing date of the report the book comes from; null when not stamped. */
  filing_date: string | null;
  /** Provenance label carried by the selected filing date. */
  filing_date_source?: "exact" | "approx" | null;
  /** True when at least one position was newly reported at the selected teo. */
  has_new_data?: boolean;
  /** Number of source filing rows published for the selected teo. */
  book_rows?: number | null;
  /** Market value dropped by the model universe gate. */
  universe_dropped_mv?: number | null;
  /** Tickers are labels from the current symbol registry, not historical labels. */
  ticker_as_of?: "current_registry";
  /** Net assets from the filing's own header; null when the filing lacks one. */
  net_assets: number | null;
  /**
   * Denominator of `weight`: filed net assets, else the book's gross value.
   * Never the net in-model value, which for a long/short book is a sliver
   * of capital and would inflate every weight.
   */
  weight_basis: "net_assets" | "gross";
  book: FundBookSummary;
  coverage: FundBookCoverage;
}

/**
 * The fund's full book from its latest or selected filed report, shorts
 * included, from the per-fund `ds_ph.zarr` (`adj_mv (symbol, teo)`, negative
 * = short). Months after a filing carry the same positions forward. Undated
 * reads retain the newest-teo-with-reported-AUM rule; dated report-time reads
 * require newly reported data, and availability reads use the filing date.
 * Ranked by
 * |adj_mv| descending, then bw_sym_id, and cut to `n`; `book` totals cover
 * every position. `weight` keeps its sign and is adj_mv over filed net assets
 * (`aum_source == 1`, the N-PORT header). When the filing has no header,
 * `aum_reported` is only Σ adj_mv, which for a long/short book is the net,
 * so weights fall back to the book's gross value instead. Each holding carries `ticker`, and `coverage` says
 * how much of the book has one. Returns null when the
 * fund has no ds_ph.zarr, no eligible point-in-time column, or no non-zero
 * holdings.
 *
 * `readFundHoldingsTopN` (the precomputed top-25 longs) stays the tearsheet
 * path; this is the client-facing full portfolio.
 */
export async function readFundHoldingsBook(
  bwFundId: string,
  n = 25,
  asOf?: string,
  timeBasis: FundHoldingsTimeBasis = "report_date",
): Promise<FundHoldingsBook | null> {
  const ck = asOf
    ? generateCacheKey("funds_zarr", "fund_holdings_book_v5", {
        fund: bwFundId,
        as_of: asOf,
        time_basis: timeBasis,
      })
    : generateCacheKey("funds_zarr", "fund_holdings_book_v4", { fund: bwFundId });
  let labelsFailed = false;
  const full = await withZarrCache<FundHoldingsBook | null>(
    ck,
    async () => {
      const grp = await openFundZarrGroup(bwFundId, "ds_ph.zarr");
      if (!grp) return null;
      const teos = await readTeoStrings(grp);
      const symbols = await readSymbolStrings(grp);
      if (!teos || teos.length === 0 || !symbols || symbols.length === 0) return null;

      const [aumReported, aumErm3, aumSource, droppedMv, filingDates] = await Promise.all([
        readFloatSlice1d(grp, "aum_reported", 0, teos.length),
        readFloatSlice1d(grp, "aum_erm3", 0, teos.length),
        readFloatSlice1d(grp, "aum_source", 0, teos.length),
        readFloatSlice1d(grp, "identity_dropped_mv", 0, teos.length),
        readDatetimeVarStrings(grp, "filing_date"),
      ]);

      const [universeDroppedMv, filingDateSources] = asOf
        ? await Promise.all([
            readFloatSlice1d(grp, "universe_dropped_mv", 0, teos.length),
            readFloatSlice1d(grp, "filing_date_source", 0, teos.length),
          ])
        : [null, null];

      const newDataByTeo = new Map<number, boolean>();
      const hasNewDataAt = async (idx: number): Promise<boolean> => {
        const cached = newDataByTeo.get(idx);
        if (cached !== undefined) return cached;
        const column = await readNumericAtTeo(grp, "has_new_data", idx, symbols.length);
        const value = column?.some((cell) => cell != null && cell !== 0) ?? false;
        newDataByTeo.set(idx, value);
        return value;
      };
      const teoIdx = await selectFundHoldingsTeoIndex({
        teos,
        filingDates,
        aumReported,
        aumErm3,
        asOf,
        timeBasis,
        hasNewDataAt,
      });
      if (teoIdx < 0) return null;

      const adjMv = await readFloatAtTeo(grp, "adj_mv", teoIdx, symbols.length);
      if (!adjMv) return null;
      const hasNewData = asOf ? await hasNewDataAt(teoIdx) : undefined;
      const aumRep = aumReported?.[teoIdx] ?? null;
      const netErm3 = aumErm3?.[teoIdx] ?? null;
      // aum_source 1 = N-PORT NET_ASSETS header; 0 = Σ adj_mv fallback.
      const netAssets = aumSource?.[teoIdx] === 1 && aumRep != null && aumRep > 0 ? aumRep : null;

      const holdings: FundHolding[] = [];
      const book: FundBookSummary = {
        n_long: 0, n_short: 0, long_mv: 0, short_mv: 0, net_mv: 0, gross_mv: 0,
        long_pct_nav: null, short_pct_nav: null, net_pct_nav: null, gross_pct_nav: null,
      };
      for (let i = 0; i < adjMv.length; i++) {
        const v = adjMv[i];
        if (v == null || v === 0) continue;
        holdings.push({ bw_sym_id: symbols[i]!, adj_mv: v, weight: null });
        if (v > 0) {
          book.n_long++;
          book.long_mv += v;
        } else {
          book.n_short++;
          book.short_mv += v;
        }
      }
      if (holdings.length === 0) return null;
      book.net_mv = book.long_mv + book.short_mv;
      book.gross_mv = book.long_mv - book.short_mv;
      if (netAssets != null) {
        book.long_pct_nav = book.long_mv / netAssets;
        book.short_pct_nav = book.short_mv / netAssets;
        book.net_pct_nav = book.net_mv / netAssets;
        book.gross_pct_nav = book.gross_mv / netAssets;
      }
      const weightBasis: FundHoldingsBook["weight_basis"] = netAssets != null ? "net_assets" : "gross";
      const denom = netAssets ?? book.gross_mv;
      for (const h of holdings) h.weight = denom > 0 ? h.adj_mv / denom : null;
      holdings.sort(
        (a, b) =>
          Math.abs(b.adj_mv) - Math.abs(a.adj_mv) ||
          (a.bw_sym_id < b.bw_sym_id ? -1 : a.bw_sym_id > b.bw_sym_id ? 1 : 0),
      );

      // Label every position (not just the page) so coverage covers the book.
      const labels = await resolveSymIdsToTickers(holdings.map((h) => h.bw_sym_id));
      labelsFailed = labels.size === 0;
      let nWithTicker = 0;
      let grossWithTicker = 0;
      for (const h of holdings) {
        h.ticker = labels.get(h.bw_sym_id)?.ticker ?? null;
        if (h.ticker) {
          nWithTicker++;
          grossWithTicker += Math.abs(h.adj_mv);
        }
      }
      let bookRows: number | null = null;
      if (asOf) {
        const attrs = (grp.attrs ?? {}) as Record<string, unknown>;
        const variableBookRows = await readOptionalNumericScalarAtTeo(grp, "book_rows", teoIdx);
        bookRows = resolveFundBookRowsAtTeo(
          variableBookRows,
          attrs.book_rows,
          teoIdx,
          teos[teoIdx]!,
        );
      }
      return {
        teo: teos[teoIdx]!,
        filing_date: filingDates?.[teoIdx] ?? null,
        ...(asOf
          ? {
              report_date: teos[teoIdx]!,
              time_basis: timeBasis,
              filing_date_source: decodeFundFilingDateSource(filingDateSources?.[teoIdx]),
              has_new_data: hasNewData,
              book_rows: bookRows,
              universe_dropped_mv: universeDroppedMv?.[teoIdx] ?? null,
              ticker_as_of: "current_registry" as const,
            }
          : {}),
        aum_reported: aumRep,
        aum_erm3: netErm3,
        net_assets: netAssets,
        weight_basis: weightBasis,
        n_holdings_returned: holdings.length,
        n_total_holdings: holdings.length,
        holdings,
        book,
        coverage: {
          n_positions: holdings.length,
          n_with_ticker: nWithTicker,
          gross_with_ticker: book.gross_mv > 0 ? grossWithTicker / book.gross_mv : 0,
          unmatched_mv: droppedMv?.[teoIdx] ?? null,
        },
      };
    },
    // A failed ticker lookup must not pin an unlabelled book for the TTL.
    { emptyValue: null, cacheable: () => !labelsFailed },
  );
  if (!full) return null;
  if (isBookHeld(bwFundId, full.teo)) throw new FundDataWithheldError();

  // Scrub outside the cache boundary (see readFundHoldingsTopN).
  const top = await applyScrubToHoldings(full.holdings.slice(0, Math.max(1, n)));
  return { ...full, n_holdings_returned: top.length, holdings: top };
}

/**
 * Long/short totals of the latest filed ds_ph column, for the F1 long-short
 * guard (`lib/funds/long-short-guard.ts`). Reads the four (teo,) vectors and
 * one adj_mv column; no symbol labels. Null when the fund has no ds_ph.zarr
 * or no filed column.
 */
export async function readFundBookShape(bwFundId: string): Promise<FundBookShape | null> {
  const ck = generateCacheKey("funds_zarr", "fund_book_shape_v1", { fund: bwFundId });
  return withZarrCache<FundBookShape | null>(
    ck,
    async () => {
      const grp = await openFundZarrGroup(bwFundId, "ds_ph.zarr");
      if (!grp) return null;
      const teos = await readTeoStrings(grp);
      const symbols = await readSymbolStrings(grp);
      if (!teos || teos.length === 0 || !symbols || symbols.length === 0) return null;
      const [aumErm3, aumReported, aumSource] = await Promise.all([
        readFloatSlice1d(grp, "aum_erm3", 0, teos.length),
        readFloatSlice1d(grp, "aum_reported", 0, teos.length),
        readFloatSlice1d(grp, "aum_source", 0, teos.length),
      ]);
      if (!aumErm3) return null;
      const idx = latestFiledColumn(aumErm3);
      if (idx < 0) return null;
      const adjMv = await readFloatAtTeo(grp, "adj_mv", idx, symbols.length);
      if (!adjMv) return null;
      return totalBookColumn(teos[idx]!, adjMv, aumReported?.[idx] ?? null, aumSource?.[idx] ?? null);
    },
    { emptyValue: null },
  );
}

// ---------------------------------------------------------------------------
// Hedge ratios — ds_hr.zarr (Slice 7)
//
// Layout: coords (teo, symbol = ETF symbol); data_vars L1_HR / L2_HR / L3_HR
// each (teo, symbol). Many entries are NaN (an ETF only has a non-NaN HR
// at the level where it's the matched factor ETF). At the latest teo we
// return per-level lists of { etf, hr } dropping NaN entries.
// ---------------------------------------------------------------------------

/** How many trailing all-empty ds_hr teos to walk back over (ds_ph's
 * trailing forward-fill cap is a few month-ends). */
const MAX_EMPTY_TAIL_TEOS = 24;

/** Read all symbols at one teo from a (teo, symbol) float var. */
async function readFloatRowAtTeo(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
  nSymbols: number,
): Promise<(number | null)[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [teoIdx, slice(0, nSymbols)]);
    const d = ch?.data;
    if (d instanceof Float32Array || d instanceof Float64Array) {
      return Array.from(d, (x) => (Number.isFinite(x) ? x : null));
    }
    return null;
  } catch (err) {
    // Missing hedge-level var → empty leg (expected for sparse ds_hr);
    // transport failure → rethrow so a truncated snapshot is never cached.
    if (err instanceof NodeNotFoundError || err instanceof KeyError) {
      return null;
    }
    throw err;
  }
}

export interface HedgeLeg {
  etf: string;
  hr: number;
}

export interface FundHedgeSnapshot {
  teo: string;
  /**
   * Report date of the filed holdings behind `teo`'s weights. ds_ph
   * forward-fills a filing onto later month-ends, so this can be months
   * older than `teo`. Null on stores written before the coord existed.
   */
  holdings_teo: string | null;
  L1: HedgeLeg[];
  L2: HedgeLeg[];
  L3: HedgeLeg[];
  /**
   * How the ratios were estimated. `holdings`: filed weights × per-stock hedge
   * ratios (funds, `ds_hr.zarr`). `returns_regression`: rolling regression of
   * the entity's own returns on the ETFs (filers, `ds_hedge.zarr`, RMAPI-17).
   */
  basis?: "holdings" | "returns_regression";
  /** Regression variant served, for `returns_regression` (`diversified`). */
  view?: string;
  /** Quality of the regression at `teo`, for `returns_regression` only. */
  fit?: HedgeRegressionFit;
}

export interface HedgeRegressionFit {
  /** Out-of-sample R² over the next `oos_horizon_days` sessions. */
  oos_r2: number | null;
  /** Share of return variance explained after each layer. */
  layer_explained_r2: { L1: number | null; L2: number | null; L3: number | null };
  /** Annualized volatility left after the L3 hedge. */
  unhedgeable_vol: number | null;
  alpha_annualized: number | null;
  n_obs_train: number | null;
  window_days: number | null;
  oos_horizon_days: number | null;
}

/**
 * Latest L1/L2/L3 hedge ratios for a fund. Returns null when the per-fund
 * `ds_hr.zarr` is missing or empty.
 */
export async function readFundHedgeLatest(
  bwFundId: string,
): Promise<FundHedgeSnapshot | null> {
  const ck = generateCacheKey("funds_zarr", "fund_hedge_latest_v2", { fund: bwFundId });
  const hedge = await withZarrCache(ck, () => computeFundHedgeLatest(bwFundId), {
    emptyValue: null,
  });
  if (hedge && (isHedgeHeld(bwFundId) || isBookHeld(bwFundId, hedge.holdings_teo ?? hedge.teo))) throw fundWithheldError(bwFundId);
  return hedge;
}

async function computeFundHedgeLatest(
  bwFundId: string,
): Promise<FundHedgeSnapshot | null> {
  const grp = await openFundZarrGroup(bwFundId, "ds_hr.zarr");
  if (!grp) return null;

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;

  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;

  // Serve the latest teo that carries a hedge. Trailing teos past ds_ph's
  // forward-fill cap have no book: NaN in current stores, an exact 0.0 in
  // stores written before Funds_DAG stopped zero-filling them (VFMF served
  // L1 SPY = 0 at a future month-end). A row with no finite non-zero leg is
  // treated as empty.
  const isEmpty = (row: (number | null)[] | null) =>
    !row || row.every((v) => v == null || v === 0);
  let teoIdx = -1;
  let l1: (number | null)[] | null = null;
  let l2: (number | null)[] | null = null;
  let l3: (number | null)[] | null = null;
  for (let i = teos.length - 1; i >= Math.max(0, teos.length - MAX_EMPTY_TAIL_TEOS); i--) {
    [l1, l2, l3] = await Promise.all([
      readFloatRowAtTeo(grp, "L1_HR", i, symbols.length),
      readFloatRowAtTeo(grp, "L2_HR", i, symbols.length),
      readFloatRowAtTeo(grp, "L3_HR", i, symbols.length),
    ]);
    if (!(isEmpty(l1) && isEmpty(l2) && isEmpty(l3))) {
      teoIdx = i;
      break;
    }
  }
  if (teoIdx < 0) return null;
  const teo = teos[teoIdx]!;
  const holdingsTeos = await readDatetimeVarStrings(grp, "holdings_teo");
  const holdings_teo = holdingsTeos?.[teoIdx] || null;

  const symbolNames = symbols;
  function pack(row: (number | null)[] | null): HedgeLeg[] {
    if (!row) return [];
    const legs: HedgeLeg[] = [];
    for (let i = 0; i < row.length; i++) {
      const v = row[i];
      if (v != null) legs.push({ etf: symbolNames[i]!, hr: v });
    }
    return legs;
  }

  const out: FundHedgeSnapshot = {
    teo,
    holdings_teo,
    L1: pack(l1),
    L2: pack(l2),
    L3: pack(l3),
    basis: "holdings",
  };
  if (out.L1.length === 0 && out.L2.length === 0 && out.L3.length === 0) {
    return null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-cell cohort portfolio — Slice 6 (portfolio_style/{Cell_Name}/ds_portfolio.zarr)
// dims (teo, weighting); weighting = ['ew', 'mv'].
// ---------------------------------------------------------------------------

/** Read coord values for `weighting` (e.g. ["ew","mv"]). */
async function readWeightingCoord(
  grp: Group<Readable>,
): Promise<string[] | null> {
  try {
    const loc = grp.resolve("weighting");
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, null);
    const d = ch?.data;
    if (d instanceof UnicodeStringArray) {
      const out: string[] = [];
      for (let i = 0; i < d.length; i++) out.push(String(d.get(i)).trim());
      return out;
    }
    if (Array.isArray(d)) return d.map((v) => String(v).trim());
    return null;
  } catch {
    return null;
  }
}

/** Read all (teo, weighting) values in [t0, t1) for a (teo, weighting) float var. */
async function readFloatSliceTeoByWeighting(
  grp: Group<Readable>,
  varName: string,
  t0: number,
  t1: number,
  nWeighting: number,
): Promise<(number | null)[][] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [slice(t0, t1), slice(0, nWeighting)]);
    const d = ch?.data;
    if (!(d instanceof Float32Array || d instanceof Float64Array)) return null;
    const T = t1 - t0;
    const out: (number | null)[][] = [];
    for (let i = 0; i < T; i++) {
      const row: (number | null)[] = [];
      for (let w = 0; w < nWeighting; w++) {
        const v = d[i * nWeighting + w];
        row.push(v != null && Number.isFinite(v) ? v : null);
      }
      out.push(row);
    }
    return out;
  } catch {
    return null;
  }
}

const COHORT_PORTFOLIO_VARS = [
  "portfolio_gross_return",
  "portfolio_market_return",
  "portfolio_sector_return",
  "portfolio_subsector_return",
  "portfolio_style_return",
  "portfolio_idiosyncratic_return",
  "identity_residual",
  "weight_sum",
  "n_holdings_active",
  "effective_n",
  "top10_weight_sum",
] as const;

export type CohortPortfolioVarName = (typeof COHORT_PORTFOLIO_VARS)[number];

export interface CohortPortfolioRowPerWeighting {
  portfolio_gross_return: number | null;
  portfolio_market_return: number | null;
  portfolio_sector_return: number | null;
  portfolio_subsector_return: number | null;
  portfolio_style_return: number | null;
  portfolio_idiosyncratic_return: number | null;
  identity_residual: number | null;
  weight_sum: number | null;
  n_holdings_active: number | null;
  effective_n: number | null;
  top10_weight_sum: number | null;
}

export interface CohortPortfolioRow {
  teo: string;
  ew: CohortPortfolioRowPerWeighting | null;
  mv: CohortPortfolioRowPerWeighting | null;
  /** The `mv` figures are withheld (null) while they are being rebuilt. */
  mv_withheld?: true;
}

export interface CohortPortfolioOptions {
  startDate?: string;
  endDate?: string;
}

/**
 * Per-cell cohort portfolio time series. Returns rows per teo with both
 * EW + MV blocks side-by-side.
 */
export async function readStyleCohortPortfolioSeries(
  pathComponent: string,
  options: CohortPortfolioOptions = {},
): Promise<CohortPortfolioRow[]> {
  const ck = generateCacheKey("funds_zarr", "style_cohort_portfolio", {
    cell: pathComponent,
    start: options.startDate ?? "",
    end: options.endDate ?? "",
  });
  const rows = await withZarrCache(
    ck,
    () => computeStyleCohortPortfolioSeries(pathComponent, options),
    { emptyValue: [] },
  );
  return withholdStyleRows(pathComponent.replace(/_/g, "-"), rows);
}

async function computeStyleCohortPortfolioSeries(
  pathComponent: string,
  options: CohortPortfolioOptions,
): Promise<CohortPortfolioRow[]> {
  const grp = await openCohortZarrGroup(
    "portfolio_style",
    pathComponent,
    "ds_portfolio.zarr",
  );
  if (!grp) return [];

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return [];

  const weightings = await readWeightingCoord(grp);
  if (!weightings || weightings.length === 0) return [];

  let t0 = 0;
  let t1 = teos.length;
  if (options.startDate) {
    while (t0 < t1 && teos[t0]! < options.startDate) t0++;
  }
  if (options.endDate) {
    while (t1 > t0 && teos[t1 - 1]! > options.endDate) t1--;
  }
  if (t0 >= t1) return [];

  const series = await Promise.all(
    COHORT_PORTFOLIO_VARS.map(async (varName) => ({
      name: varName,
      data: await readFloatSliceTeoByWeighting(
        grp,
        varName,
        t0,
        t1,
        weightings.length,
      ),
    })),
  );

  const rows: CohortPortfolioRow[] = [];
  for (let i = 0; i < t1 - t0; i++) {
    const row: CohortPortfolioRow = {
      teo: teos[t0 + i]!,
      ew: null,
      mv: null,
    };
    for (let w = 0; w < weightings.length; w++) {
      const wKey = weightings[w]!.toLowerCase();
      if (wKey !== "ew" && wKey !== "mv") continue;
      const block: Record<string, number | null> = {};
      for (const s of series) {
        block[s.name] = s.data?.[i]?.[w] ?? null;
      }
      row[wKey as "ew" | "mv"] = block as unknown as CohortPortfolioRowPerWeighting;
    }
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Per-cell cohort holdings — Slice 5b (equity_style_9box/{Cell_Name}/ds_symbols.zarr)
// dims (teo, symbol, weighting) for weight + contribution_*; (teo, symbol)
// for n_funds_holding. Top-N at latest teo for one weighting.
// ---------------------------------------------------------------------------

/** Read a single (teoIdx, *, weightingIdx) slice from a (teo, symbol, weighting) float var. */
async function readFloat3dSlice(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
  nSymbols: number,
  weightingIdx: number,
): Promise<(number | null)[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [teoIdx, slice(0, nSymbols), weightingIdx]);
    const d = ch?.data;
    if (!(d instanceof Float32Array || d instanceof Float64Array)) return null;
    return Array.from(d, (x) => (Number.isFinite(x) ? x : null));
  } catch {
    return null;
  }
}

/** Read all symbols at one teo for a (teo, symbol) integer var (e.g. n_funds_holding). */
async function readIntRowAtTeoSymbol(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
  nSymbols: number,
): Promise<(number | null)[] | null> {
  try {
    const loc = grp.resolve(varName);
    const arr = await open.v2(loc, { kind: "array" });
    const ch = await get(arr, [teoIdx, slice(0, nSymbols)]);
    const d = ch?.data;
    if (
      d instanceof Int32Array ||
      d instanceof Int16Array ||
      d instanceof Float32Array ||
      d instanceof Float64Array
    ) {
      return Array.from(d, (x) => (Number.isFinite(x) ? x : null));
    }
    return null;
  } catch {
    return null;
  }
}

export interface CohortHolding {
  bw_sym_id: string;
  weight: number;
  contribution_gross: number | null;
  contribution_market: number | null;
  contribution_sector: number | null;
  contribution_subsector: number | null;
  contribution_idiosyncratic: number | null;
  n_funds_holding: number | null;
}

export interface CohortHoldingsSnapshot {
  teo: string;
  weighting: "ew" | "mv";
  n_returned: number;
  n_total_holdings: number;
  holdings: CohortHolding[];
}

/**
 * Top-N cohort holdings at the latest teo for the chosen weighting. Sorted
 * by `weight` descending. Returns null when the per-cell zarr is missing
 * or the requested weighting isn't present.
 */
export async function readStyleCohortHoldingsTopN(
  pathComponent: string,
  options: { weighting?: "ew" | "mv"; n?: number } = {},
): Promise<CohortHoldingsSnapshot | null> {
  const requestedWeighting = options.weighting ?? "mv";
  const n = options.n ?? 25;
  const safeN = Math.min(Math.max(n, 1), 100);

  const ck = generateCacheKey("funds_zarr", "style_cohort_holdings_top", {
    cell: pathComponent,
    weighting: requestedWeighting,
    n: safeN,
  });
  const snapshot = await withZarrCache(
    ck,
    () => computeStyleCohortHoldingsTopN(pathComponent, requestedWeighting, safeN),
    { emptyValue: null },
  );
  if (!snapshot) return null;
  // Scrub outside the cache boundary — see readFundHoldingsTopN.
  return {
    ...snapshot,
    holdings: await applyScrubToHoldings(snapshot.holdings),
  };
}

async function computeStyleCohortHoldingsTopN(
  pathComponent: string,
  requestedWeighting: "ew" | "mv",
  safeN: number,
): Promise<CohortHoldingsSnapshot | null> {
  const grp = await openCohortZarrGroup(
    "equity_style_9box",
    pathComponent,
    "ds_symbols.zarr",
  );
  if (!grp) return null;

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;
  const weightings = await readWeightingCoord(grp);
  if (!weightings || weightings.length === 0) return null;

  const teoIdx = teos.length - 1;
  const teo = teos[teoIdx]!;
  const wIdx = weightings.findIndex((w) => w.toLowerCase() === requestedWeighting);
  if (wIdx < 0) return null;

  const [
    weightVec,
    contribGross,
    contribMarket,
    contribSector,
    contribSubsector,
    contribIdio,
    nFundsHolding,
  ] = await Promise.all([
    readFloat3dSlice(grp, "weight", teoIdx, symbols.length, wIdx),
    readFloat3dSlice(grp, "contribution_gross", teoIdx, symbols.length, wIdx),
    readFloat3dSlice(grp, "contribution_market", teoIdx, symbols.length, wIdx),
    readFloat3dSlice(grp, "contribution_sector", teoIdx, symbols.length, wIdx),
    readFloat3dSlice(grp, "contribution_subsector", teoIdx, symbols.length, wIdx),
    readFloat3dSlice(grp, "contribution_idiosyncratic", teoIdx, symbols.length, wIdx),
    readIntRowAtTeoSymbol(grp, "n_funds_holding", teoIdx, symbols.length),
  ]);
  if (!weightVec) return null;

  const all: CohortHolding[] = [];
  for (let i = 0; i < weightVec.length; i++) {
    const w = weightVec[i];
    if (w != null && w > 0) {
      all.push({
        bw_sym_id: symbols[i]!,
        weight: w,
        contribution_gross: contribGross?.[i] ?? null,
        contribution_market: contribMarket?.[i] ?? null,
        contribution_sector: contribSector?.[i] ?? null,
        contribution_subsector: contribSubsector?.[i] ?? null,
        contribution_idiosyncratic: contribIdio?.[i] ?? null,
        n_funds_holding: nFundsHolding?.[i] ?? null,
      });
    }
  }
  if (all.length === 0) return null;

  all.sort((a, b) => b.weight - a.weight);
  const top = all.slice(0, safeN);

  return {
    teo,
    weighting: requestedWeighting,
    n_returned: Math.min(safeN, all.length),
    n_total_holdings: all.length,
    holdings: top,
  };
}

// ===========================================================================
// 13F FILER READERS (D.8 Phase 1)
//
// Per-filer stores live under bw_filer_id/{BW-FILER-CIK...}/ — same internal
// helpers, different path prefix. Phase 1 schemas:
//
//   ds_ph.zarr        coords (symbol = bw_sym_id post-D.8.1, teo);
//                     data_vars adj_mv (symbol, teo). Pre-D.8.1 the symbol
//                     coord is a raw 9-char security id — readers tolerate
//                     either by treating the coord as opaque string ids and
//                     surfacing them under `security_id`.
//   ds_portfolio.zarr dim (teo,); diagnostics + AUM + portfolio style
//                     attribution columns. Return components (Phase 2)
//                     are absent for filers today and read as null.
//
// Schema-v2 (the accession-vintage rebuild) adds a per-event store beside
// them:
//
//   ds_filing_vintages.zarr  dims (symbol, filing_event); every accession
//                     ever filed by the filer, carrying per-event
//                     accession_number / filing_type / amendment_type.
//                     ds_ph is the latest-filed-per-quarter view derived
//                     from it. Read here only to resolve the selected
//                     panel's form type + amendment semantics, which the
//                     compatibility view doesn't project onto `teo`.
// ===========================================================================

export interface FilerHolding {
  /**
   * Opaque security id from the zarr's `symbol` coord. Post-D.8.1 this is
   * a `bw_sym_id` (FIGI namespace, `BW-{eodhd_code}`). Pre-migration this
   * may be a raw 9-char security identifier — surfaced as-is so consumers
   * can detect the transition by string shape (`BW-` prefix vs digits).
   */
  security_id: string;
  adj_mv: number;
  /** Fraction of total in-portfolio AUM at this teo. Null when AUM is null/0. */
  weight: number | null;
  /** Display ticker when enriched from Supabase `symbols` / registry (optional). */
  ticker?: string | null;
  /** Company name when enriched from Supabase `symbols` / registry (optional). */
  name?: string | null;
  /** Latest daily L3 explained-risk shares from `security_history_latest` (optional). */
  l3_market_er?: number | null;
  l3_sector_er?: number | null;
  l3_subsector_er?: number | null;
  l3_residual_er?: number | null;
  /**
   * Share-class projection disclosure (G.100): present when this holding's
   * class is not the one ERM3 models and its `l3_*` fields come from the
   * modelled sibling named here. Substitution must be reported, never
   * silent (the G.35 doctrine).
   */
  modelled_as?: {
    security_id: string;
    ticker: string | null;
    requested_class: string | null;
    modelled_class: string | null;
  } | null;
}

export interface FilerHoldingsSnapshot {
  teo: string;
  /** H.307 (8): first row of this page in the adj_mv ranking (set by readFilerHoldingsTopN). */
  offset?: number;
  /** Offset of the next page; null on the last page (set by readFilerHoldingsTopN). */
  next_offset?: number | null;
  /** The book has more rows than FILER_HOLDINGS_MAX_DEPTH (50,000); pages stop there. */
  truncated_at_max_depth?: boolean;
  /** Valid-time stamp (D.8.39): the 13F reporting period end. Equal to `teo`. */
  report_date: string;
  /**
   * Knowledge-time stamp (D.8.39): EDGAR date_filed of the surviving
   * (latest-filed) submission for this report_date. Null on pre-1.4-schema
   * zarrs that don't carry the `filing_date` var yet.
   */
  filing_date: string | null;
  /**
   * Which time axis resolved an `as_of` selection: `filing_date` (knowledge
   * mode — what was public by that date) or `report_date` (fallback when the
   * zarr has no filing_date var; overstates what was knowable by up to the
   * statutory 13F lag).
   */
  as_of_basis: "filing_date" | "report_date";
  /**
   * EDGAR accession number of the surviving submission for this quarter —
   * the one whose positions this panel reports. Null until the schema-v2
   * (vintage-derived) `ds_ph` carries the `accession_number` teo coord.
   */
  accession_number: string | null;
  /**
   * SEC submission type of that accession (`13F-HR`, `13F-HR/A`, `13F-NT`,
   * …) — the *form*, not the report quarter. Null when neither the schema-v2
   * `ds_ph` nor the accession-vintage store carries it.
   */
  filing_type: string | null;
  /**
   * Cover-page amendment semantics of that accession, as classified by the
   * Funds_DAG 13F parser: `ORIGINAL`, `RESTATEMENT`, `NEW_HOLDINGS`, or
   * `UNKNOWN` (an amendment whose cover page didn't say). Never inferred
   * from a `/A` suffix here — a null means the upstream classification
   * isn't published yet, which is not the same as `UNKNOWN`.
   */
  amendment_type: string | null;
  /** Total value on the filing's information table, as filed (accession-vintage `reported_aum_usd`). */
  total_aum_usd: number | null;
  /** Sum of `adj_mv` over the in-ERM3 mapped subset; null pre-D.8.1. */
  aum_in_erm3: number | null;
  /** Filed value mapped to a security id (accession-vintage `mapped_aum_usd`). */
  mapped_aum_usd?: number | null;
  /** Filed value that maps to no security id; absent from `holdings` (accession-vintage `unresolved_aum_usd`). */
  unresolved_aum_usd?: number | null;
  /**
   * Denominator of `weight`: `sum_of_positions` = Σ positive `adj_mv` in this book (equals `aum_in_erm3`);
   * `total_aum_usd` only on older stores that carried that variable.
   */
  weight_basis?: "sum_of_positions" | "total_aum_usd";
  /** Ticker coverage of the returned rows (set by the route's enrichment). */
  ticker_coverage?: FilerTickerCoverage;
  n_holdings_returned: number;
  n_total_holdings: number;
  holdings: FilerHolding[];
}

export interface FilerTickerCoverage {
  n_with_ticker: number;
  n_without_ticker: number;
  adj_mv_with_ticker: number;
  adj_mv_without_ticker: number;
  /** Returned rows with no ticker; submit these by `security_id`, or account for their value. */
  security_ids_without_ticker: string[];
}

/**
 * Top-N holdings for a 13F filer. Default n=25 at the latest teo. With
 * `asOf`, selects the latest quarter *known* by that date — filing_date <=
 * asOf when the zarr carries per-teo filing dates, else report_date <= asOf
 * (the basis used is surfaced on the snapshot). Returns null when the filer
 * has no zarr, no positive holdings, or nothing was known by `asOf`.
 *
 * Symmetric to `readFundHoldingsTopN` but reads `bw_filer_id/...` and
 * surfaces the security id under `security_id` (since pre-D.8.1 it may be
 * a raw security id rather than bw_sym_id).
 */
/** Deepest row a page may reach (offset + limit); larger books are served to this depth. */
export const FILER_HOLDINGS_MAX_DEPTH = 50_000;

export async function readFilerHoldingsTopN(
  bwFilerId: string,
  n = 25,
  asOf?: string,
  offset = 0,
): Promise<FilerHoldingsSnapshot | null> {
  const safeN = Math.min(Math.max(n, 1), 1000);
  const safeOffset = Math.min(Math.max(Math.floor(offset), 0), FILER_HOLDINGS_MAX_DEPTH - 1);
  const depth = Math.min(safeOffset + safeN, FILER_HOLDINGS_MAX_DEPTH);
  const ck = generateCacheKey("funds_zarr", "filer_holdings_top", {
    filer: bwFilerId,
    n: depth,
    as_of: asOf ?? "",
    v: 4, // + filed AUM (reported/mapped/unresolved) and weight_basis (RMAPI-18)
  });
  const snapshot = await withZarrCache(
    ck,
    () => computeFilerHoldingsTopN(bwFilerId, depth, asOf),
    { emptyValue: null },
  );
  if (!snapshot) return null;
  // H.307 (8): page past the first 1,000 holdings. Rows are ranked by adj_mv descending; a page is a slice of that
  // ranking, so pages never overlap and their union is the whole book (to FILER_HOLDINGS_MAX_DEPTH).
  const page = snapshot.holdings.slice(safeOffset, safeOffset + safeN);
  const end = safeOffset + page.length;
  const nextOffset =
    end < Math.min(snapshot.n_total_holdings, FILER_HOLDINGS_MAX_DEPTH) ? end : null;
  // Scrub outside the cache boundary — see readFundHoldingsTopN. Offsets stay in ranking space, so a scrubbed row
  // shortens its page without shifting the next one.
  const holdings = await applyScrubToFilerHoldings(page);
  return {
    ...snapshot,
    n_holdings_returned: holdings.length,
    holdings,
    offset: safeOffset,
    next_offset: nextOffset,
    // A book deeper than FILER_HOLDINGS_MAX_DEPTH is served to that depth; this says so instead of a silent stop.
    truncated_at_max_depth: snapshot.n_total_holdings > FILER_HOLDINGS_MAX_DEPTH,
  };
}

/**
 * The selected quarter's surviving 13F submission, identified. Panel-level:
 * one accession state per report quarter, not per holding row.
 */
export type FilingIdentity = Pick<
  FilerHoldingsSnapshot,
  "accession_number" | "filing_type" | "amendment_type"
>;

/** Empty-string cells in an object-dtype zarr coord mean "not recorded". */
function nonEmpty(v: string | undefined | null): string | null {
  const s = v?.trim();
  return s ? s : null;
}

/**
 * Pick one axis position out of a string coord, but only when the coord's
 * length matches the axis — a same-named variable on another dim would
 * otherwise index into the wrong entity. Absent/misaligned/blank → null.
 */
function pickAligned(
  vals: string[] | null,
  idx: number,
  axisLength: number,
): string | null {
  if (!vals || vals.length !== axisLength) return null;
  return nonEmpty(vals[idx]);
}

/**
 * Resolve the selected quarter's filing identity from raw ds_ph teo-axis
 * coords. Pure; exported for tests.
 *
 * Nothing is inferred: a `13F-HR/A` with no published amendment_type stays
 * `amendment_type: null`, never `UNKNOWN` (which is a real upstream
 * classification meaning "the amendment's cover page didn't declare which").
 */
export function selectFilingIdentity(
  coords: {
    accession_number: string[] | null;
    filing_type: string[] | null;
    amendment_type: string[] | null;
  },
  teoIdx: number,
  nTeos: number,
): FilingIdentity {
  return {
    accession_number: pickAligned(coords.accession_number, teoIdx, nTeos),
    filing_type: pickAligned(coords.filing_type, teoIdx, nTeos),
    amendment_type: pickAligned(coords.amendment_type, teoIdx, nTeos),
  };
}

/**
 * Fill gaps in a ds_ph-derived identity from the accession-vintage store's
 * per-event record for the *same* accession. ds_ph values win where present.
 * Pure; exported for tests.
 */
export function mergeVintageFilingIdentity(
  identity: FilingIdentity,
  fromVintages: {
    filing_type: string | null;
    amendment_type: string | null;
  } | null,
): FilingIdentity {
  if (!fromVintages) return identity;
  return {
    accession_number: identity.accession_number,
    filing_type: identity.filing_type ?? fromVintages.filing_type,
    amendment_type: identity.amendment_type ?? fromVintages.amendment_type,
  };
}

/** True when the vintage store is worth opening to complete this identity. */
export function needsVintageLookup(identity: FilingIdentity): boolean {
  return (
    identity.accession_number != null &&
    (identity.filing_type == null || identity.amendment_type == null)
  );
}

/**
 * Filing identity of the accession this panel reports — SEC form type and
 * cover-page amendment semantics for the selected quarter.
 *
 * Two sources, in order:
 *   1. `ds_ph.zarr` teo-axis coords. Schema-v2 (vintage-derived) stores carry
 *      `accession_number`; pre-schema-v2 stores carry none of the three.
 *   2. `ds_filing_vintages.zarr`, keyed on that accession number. The
 *      compatibility view does not project `filing_type` / `amendment_type`
 *      onto the teo axis, so the per-event store is the only place they
 *      exist. Opened only when ds_ph left one of them unresolved AND an
 *      accession is available to key on — never to guess at an unkeyed panel.
 */
async function readFilingIdentityAtTeo(
  grp: Group<Readable>,
  bwFilerId: string,
  teoIdx: number,
  nTeos: number,
): Promise<FilingIdentity> {
  const [accession_number, filing_type, amendment_type] = await Promise.all([
    readStringVarStrings(grp, "accession_number"),
    readStringVarStrings(grp, "filing_type"),
    readStringVarStrings(grp, "amendment_type"),
  ]);

  const identity = selectFilingIdentity(
    { accession_number, filing_type, amendment_type },
    teoIdx,
    nTeos,
  );
  if (!needsVintageLookup(identity)) return identity;

  return mergeVintageFilingIdentity(
    identity,
    await readVintageFilingIdentity(bwFilerId, identity.accession_number!),
  );
}

/**
 * Look up one accession's form type + amendment semantics in the per-filer
 * accession-vintage store. Returns null when the store isn't published, is
 * malformed, or doesn't contain that accession.
 *
 * The store's `filing_event` axis is an internal zarr detail — only the two
 * resolved scalars cross into the response.
 */
async function readVintageFilingIdentity(
  bwFilerId: string,
  accession: string,
): Promise<{ filing_type: string | null; amendment_type: string | null } | null> {
  const grp = await openFilerZarrGroup(bwFilerId, "ds_filing_vintages.zarr");
  if (!grp) return null;

  const accessions = await readStringVarStrings(grp, "accession_number");
  if (!accessions) return null;
  const idx = accessions.indexOf(accession);
  if (idx < 0) return null;

  const [filingTypes, amendmentTypes] = await Promise.all([
    readStringVarStrings(grp, "filing_type"),
    readStringVarStrings(grp, "amendment_type"),
  ]);
  const aligned = (vals: string[] | null): string | null =>
    vals && vals.length === accessions.length ? nonEmpty(vals[idx]) : null;

  return {
    filing_type: aligned(filingTypes),
    amendment_type: aligned(amendmentTypes),
  };
}

/**
 * Filed AUM of one accession from the per-filer accession-vintage store: the information-table total, the part
 * mapped to a security id, and the part that maps to none. Null when the store or accession is absent.
 */
async function readVintageFilingAum(
  bwFilerId: string,
  accession: string,
): Promise<{
  reported_aum_usd: number | null;
  mapped_aum_usd: number | null;
  unresolved_aum_usd: number | null;
} | null> {
  const grp = await openFilerZarrGroup(bwFilerId, "ds_filing_vintages.zarr");
  if (!grp) return null;
  const accessions = await readStringVarStrings(grp, "accession_number");
  const idx = accessions?.indexOf(accession) ?? -1;
  if (idx < 0) return null;
  const at = async (name: string) => (await readFloatSlice1d(grp, name, idx, idx + 1))?.[0] ?? null;
  const [reported, mapped, unresolved] = await Promise.all([
    at("reported_aum_usd"),
    at("mapped_aum_usd"),
    at("unresolved_aum_usd"),
  ]);
  return { reported_aum_usd: reported, mapped_aum_usd: mapped, unresolved_aum_usd: unresolved };
}

async function computeFilerHoldingsTopN(
  bwFilerId: string,
  safeN: number,
  asOf?: string,
): Promise<FilerHoldingsSnapshot | null> {
  const grp = await openFilerZarrGroup(bwFilerId, "ds_ph.zarr");
  if (!grp) return null;

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;

  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;

  // D.8.39: per-teo knowledge-time stamps. Absent on pre-1.4-schema zarrs.
  const filingDates = await readDatetimeVarStrings(grp, "filing_date");
  const asOfBasis: FilerHoldingsSnapshot["as_of_basis"] = filingDates
    ? "filing_date"
    : "report_date";

  let teoIdx = teos.length - 1;
  if (asOf) {
    // Latest quarter known by `asOf`: walk back from the newest teo so an
    // out-of-order amendment date on an older quarter can't shadow a
    // regularly-filed newer one.
    teoIdx = -1;
    for (let i = teos.length - 1; i >= 0; i--) {
      const known = filingDates ? filingDates[i] : teos[i];
      if (known != null && known <= asOf) {
        teoIdx = i;
        break;
      }
    }
    if (teoIdx < 0) return null;
  }
  const teo = teos[teoIdx]!;

  // RMAPI-18: current filer ds_ph carries `aum_erm3`, not `total_aum_usd` / `aum_in_erm3`; the legacy names are
  // still read for older stores. Filed AUM comes from the accession-vintage store (readVintageFilingAum).
  const [adjMv, legacyTotalAum, aumErm3, legacyAumInErm3, filingIdentity] = await Promise.all([
    readFloatAtTeo(grp, "adj_mv", teoIdx, symbols.length),
    readScalarAtTeo(grp, "total_aum_usd", teoIdx),
    readScalarAtTeo(grp, "aum_erm3", teoIdx),
    readScalarAtTeo(grp, "aum_in_erm3", teoIdx),
    readFilingIdentityAtTeo(grp, bwFilerId, teoIdx, teos.length),
  ]);
  if (!adjMv) return null;
  const filedAum = filingIdentity.accession_number
    ? await readVintageFilingAum(bwFilerId, filingIdentity.accession_number)
    : null;

  // Weights keep their pre-RMAPI-18 denominator; `weight_basis` names it. Which basis to standardize on is RMAPI-20.
  let denom = legacyTotalAum != null && legacyTotalAum > 0 ? legacyTotalAum : null;
  const weightBasis: FilerHoldingsSnapshot["weight_basis"] =
    denom != null ? "total_aum_usd" : "sum_of_positions";
  if (denom == null) {
    let sumAdj = 0;
    for (const v of adjMv) {
      if (v != null && v > 0) sumAdj += v;
    }
    denom = sumAdj > 0 ? sumAdj : null;
  }
  const holdings: FilerHolding[] = [];
  for (let i = 0; i < adjMv.length; i++) {
    const v = adjMv[i];
    if (v != null && v > 0) {
      holdings.push({
        security_id: symbols[i]!,
        adj_mv: v,
        weight: denom != null ? v / denom : null,
      });
    }
  }
  if (holdings.length === 0) return null;

  // Ties broken by security_id so a page boundary is stable across recomputes (H.307 paging).
  holdings.sort(compareHoldingsRank);
  const top = holdings.slice(0, safeN);

  return {
    teo,
    report_date: teo,
    filing_date: filingDates?.[teoIdx] ?? null,
    as_of_basis: asOfBasis,
    accession_number: filingIdentity.accession_number,
    filing_type: filingIdentity.filing_type,
    amendment_type: filingIdentity.amendment_type,
    total_aum_usd: filedAum?.reported_aum_usd ?? legacyTotalAum,
    aum_in_erm3: aumErm3 ?? legacyAumInErm3,
    mapped_aum_usd: filedAum?.mapped_aum_usd ?? null,
    unresolved_aum_usd: filedAum?.unresolved_aum_usd ?? null,
    weight_basis: weightBasis,
    n_holdings_returned: Math.min(safeN, holdings.length),
    n_total_holdings: holdings.length,
    holdings: top,
  };
}

/**
 * One row of the per-filer portfolio time series. Phase 1 emits only
 * diagnostics + AUM + (post-kernel) style-attribution metrics. Return
 * components are NULL for filers until Phase 2 lands.
 */
export interface FilerPortfolioRow {
  teo: string;
  /** The row's returns are withheld (null) while they are being rebuilt. */
  withheld?: true;
  /**
   * Knowledge-time stamp (D.8.39): EDGAR date_filed of the surviving
   * submission for this quarter. Null on pre-1.4-schema zarrs.
   */
  filing_date: string | null;
  // Diagnostics (parallel to fund-side)
  weight_sum: number | null;
  n_holdings_active: number | null;
  effective_n: number | null;
  top5_weight_sum: number | null;
  top10_weight_sum: number | null;
  weight_hhi: number | null;
  // AUM
  total_aum_usd: number | null;
  aum_in_erm3: number | null;
  // ERM3-coverage modelability inputs (post D.8.3 kernel)
  n_holdings_in_erm3: number | null;
  effective_n_in_erm3: number | null;
  coverage_in_erm3: number | null;
  // Portfolio style attribution (post D.8.3 kernel)
  portfolio_style_hhi: number | null;
  effective_n_styles: number | null;
  // Phase 2 return components — NULL on filer side until bridge attribution lands
  portfolio_gross_return: number | null;
  portfolio_market_return: number | null;
  portfolio_sector_return: number | null;
  portfolio_subsector_return: number | null;
  portfolio_idiosyncratic_return: number | null;
  identity_residual: number | null;
}

const FILER_PORTFOLIO_VARS = [
  "weight_sum",
  "n_holdings_active",
  "effective_n",
  "top5_weight_sum",
  "top10_weight_sum",
  "weight_hhi",
  "total_aum_usd",
  "aum_in_erm3",
  "n_holdings_in_erm3",
  "effective_n_in_erm3",
  "coverage_in_erm3",
  "portfolio_style_hhi",
  "effective_n_styles",
  "portfolio_gross_return",
  "portfolio_market_return",
  "portfolio_sector_return",
  "portfolio_subsector_return",
  "portfolio_idiosyncratic_return",
  "identity_residual",
] as const;

/**
 * Read the per-filer portfolio time series from GCS. Returns [] when the
 * filer has no zarr or no overlap with the date window. Variables not yet
 * emitted by the writer (e.g. style attribution pre-D.8.3, returns pre-
 * Phase 2) read as null per row.
 */
export async function readFilerPortfolioSeries(
  bwFilerId: string,
  options: FundPortfolioOptions = {},
): Promise<FilerPortfolioRow[]> {
  const ck = generateCacheKey("funds_zarr", "filer_portfolio", {
    filer: bwFilerId,
    start: options.startDate ?? "",
    end: options.endDate ?? "",
    v: 2, // D.8.39 row shape (filing_date)
  });
  const rows = await withZarrCache(ck, () => computeFilerPortfolioSeries(bwFilerId, options), {
    emptyValue: [],
  });
  return withholdFilerRows(bwFilerId, rows);
}

async function computeFilerPortfolioSeries(
  bwFilerId: string,
  options: FundPortfolioOptions,
): Promise<FilerPortfolioRow[]> {
  const grp = await openFilerZarrGroup(bwFilerId, "ds_portfolio.zarr");
  if (!grp) return [];

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return [];

  let t0 = 0;
  let t1 = teos.length;
  if (options.startDate) {
    while (t0 < t1 && teos[t0]! < options.startDate) t0++;
  }
  if (options.endDate) {
    while (t1 > t0 && teos[t1 - 1]! > options.endDate) t1--;
  }
  if (t0 >= t1) return [];

  const [series, filingDates] = await Promise.all([
    Promise.all(
      FILER_PORTFOLIO_VARS.map(async (varName) => ({
        name: varName,
        data: await readFloatSlice1d(grp, varName, t0, t1),
      })),
    ),
    // D.8.39: per-teo knowledge-time stamps. Absent on pre-1.4-schema zarrs.
    readDatetimeVarStrings(grp, "filing_date"),
  ]);

  const rows: FilerPortfolioRow[] = [];
  for (let i = 0; i < t1 - t0; i++) {
    const row: Record<string, unknown> = {
      teo: teos[t0 + i]!,
      filing_date: filingDates?.[t0 + i] ?? null,
    };
    for (const s of series) {
      row[s.name] = s.data?.[i] ?? null;
    }
    rows.push(row as unknown as FilerPortfolioRow);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Filer quality annotations (H.307; researcher API enhancements 1–2, 2026-10-06)
// ---------------------------------------------------------------------------

/** Boolean 1-D read: zarrita returns a BoolArray (indexable via .get) or a Uint8Array. */
async function readBoolVar(
  grp: Group<Readable>,
  varName: string,
): Promise<Array<boolean | null> | null> {
  try {
    const arr = await open.v2(grp.resolve(varName), { kind: "array" });
    const ch = await get(arr, null);
    const d = ch?.data as unknown;
    if (d == null) return null;
    const n = (d as { length: number }).length;
    const getter = (d as { get?: (i: number) => unknown }).get;
    const out: Array<boolean | null> = [];
    for (let i = 0; i < n; i++) {
      const v = typeof getter === "function" ? getter.call(d, i) : (d as ArrayLike<unknown>)[i];
      out.push(v == null ? null : Boolean(v));
    }
    return out;
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return null;
    throw err;
  }
}

async function computeFilerVintageQuarters(
  bwFilerId: string,
): Promise<Record<string, VintageQuarter> | null> {
  const [grp, ph] = await Promise.all([
    openFilerZarrGroup(bwFilerId, "ds_filing_vintages.zarr"),
    openFilerZarrGroup(bwFilerId, "ds_ph.zarr"),
  ]);
  if (!grp) return null;
  const [reportDates, filingDates, accessions, complete] = await Promise.all([
    readDatetimeVarStrings(grp, "report_date"),
    readDatetimeVarStrings(grp, "filing_date"),
    readStringVarStrings(grp, "accession_number"),
    readBoolVar(grp, "state_complete"),
  ]);
  if (!reportDates || !filingDates || !accessions) {
    throw new Error(`ds_filing_vintages for ${bwFilerId} lacks report_date/filing_date/accession_number`);
  }
  const n = reportDates.length;
  const [reported, mapped] = await Promise.all([
    readFloatSlice1d(grp, "reported_aum_usd", 0, n),
    readFloatSlice1d(grp, "mapped_aum_usd", 0, n),
  ]);
  // The book each portfolio row was built from: ds_ph's accession per teo (same book as ds_portfolio's returns and
  // filing_date). Without it the book-specific fields stay null rather than assuming the latest filing.
  const governing = new Map<string, string | null>();
  if (ph) {
    const [teos, phAcc] = await Promise.all([readTeoStrings(ph), readStringVarStrings(ph, "accession_number")]);
    // A ds_ph without a per-teo accession (pre-schema-v2) names no book: book fields stay null. One whose arrays
    // disagree is malformed: an error, not "no book".
    if (teos && phAcc) {
      if (phAcc.length !== teos.length) {
        throw new Error(`ds_ph for ${bwFilerId}: accession_number (${phAcc.length}) vs teo (${teos.length})`);
      }
      teos.forEach((t, i) => governing.set(t, nonEmpty(phAcc[i])));
    }
  }
  const summary = summarizeVintages(
    {
      report_date: reportDates,
      filing_date: filingDates,
      accession_number: accessions,
      state_complete: complete,
      reported_aum_usd: reported,
      mapped_aum_usd: mapped,
    },
    governing,
  );
  if (!summary) throw new Error(`ds_filing_vintages for ${bwFilerId} has arrays of unequal length`);
  return Object.fromEntries(summary);
}

/**
 * Per report date: original filing, amendment count and the row's own book (accession, completeness, mapped share
 * inputs), from `ds_filing_vintages.zarr` joined on `ds_ph`'s accession. Null when the store is not published;
 * throws when it is published but unreadable or malformed (the route reports that as `error`, not as absent).
 */
export async function readFilerVintageQuarters(
  bwFilerId: string,
): Promise<Map<string, VintageQuarter> | null> {
  const ck = generateCacheKey("funds_zarr", "filer_vintage_quarters", { filer: bwFilerId, v: 3 });
  const obj = await withZarrCache(ck, () => computeFilerVintageQuarters(bwFilerId), {
    emptyValue: null,
    ttl: FUNDS_ZARR_DAILY_SURFACE_TTL,
  });
  return obj ? new Map(Object.entries(obj)) : null;
}

/** Provenance of the filer's portfolio store, for citing the exact build a result used. */
export interface FilerDataVintage {
  schema_version: string | null;
  cusip_resolver: string | null;
  cusip_windows_fingerprint: string | null;
  returns_window_end: string | null;
  report_date_max: string | null;
}

export async function readFilerDataVintage(bwFilerId: string): Promise<FilerDataVintage | null> {
  const ck = generateCacheKey("funds_zarr", "filer_data_vintage", { filer: bwFilerId, v: 2 });
  return withZarrCache(
    ck,
    async () => {
      const grp = await openFilerZarrGroup(bwFilerId, "ds_portfolio.zarr");
      if (!grp) return null;
      const a = (grp.attrs ?? {}) as Record<string, unknown>;
      const str = (k: string): string | null => (a[k] == null ? null : String(a[k]));
      return {
        schema_version: str("schema_version"),
        cusip_resolver: str("cusip_resolver"),
        cusip_windows_fingerprint: str("cusip_windows_fingerprint"),
        returns_window_end: str("window_end"),
        report_date_max: str("report_date_max"),
      };
    },
    { emptyValue: null, ttl: FUNDS_ZARR_DAILY_SURFACE_TTL },
  );
}

const BOOK_REPAIRS_RELPATH = "_metadata/filer_book_repairs.json";

interface BookRepairsFile {
  generated_at?: string;
  filers?: Record<string, Record<string, BookRepair>>;
}

async function loadBookRepairsFile(): Promise<BookRepairsFile | null> {
  const localRoot = process.env.ZARR_FUNDS_LOCAL_ROOT?.trim();
  if (localRoot) {
    let txt: string;
    try {
      txt = await readFile(`${localRoot}/${BOOK_REPAIRS_RELPATH}`, "utf8");
    } catch {
      return null; // not published locally
    }
    return JSON.parse(txt) as BookRepairsFile;
  }
  for (const prefix of domainZarrPrefixCandidates("ZARR_FILERS_GCS_PREFIX")) {
    const file = getGcs().bucket(prefix.bucket).file(`${prefix.basePath}/${BOOK_REPAIRS_RELPATH}`);
    const [exists] = await file.exists();
    if (!exists) continue;
    const [buf] = await file.download();
    return JSON.parse(buf.toString("utf8")) as BookRepairsFile;
  }
  return null;
}

/**
 * Repair ledger for one filer, keyed by report date. Null when the ledger is not published (callers then report
 * `repair_status: null`, not "none"); an empty map when the ledger exists and lists nothing for this filer.
 */
export async function readFilerBookRepairs(bwFilerId: string): Promise<Map<string, BookRepair> | null> {
  // Daily TTL: a re-published ledger is visible within a day; v bumps on schema changes.
  const ck = generateCacheKey("funds_zarr", "filer_book_repairs", { filer: bwFilerId, v: 2 });
  const obj = await withZarrCache(
    ck,
    async () => {
      const f = await loadBookRepairsFile();
      if (!f || !f.filers) return null;
      return f.filers[bwFilerId] ?? {};
    },
    { emptyValue: null, ttl: FUNDS_ZARR_DAILY_SURFACE_TTL },
  );
  return obj ? new Map(Object.entries(obj)) : null;
}

function medianFinite(values: Array<number | null>): number | null {
  const nums = values.filter(
    (v): v is number => v != null && Number.isFinite(v),
  );
  if (nums.length === 0) return null;
  nums.sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2 === 1) return nums[mid]!;
  return (nums[mid - 1]! + nums[mid]!) / 2;
}

export interface FilerConcentrationLatest {
  teo: string;
  effective_n: number | null;
  top5_weight_sum: number | null;
  top10_weight_sum: number | null;
  weight_hhi: number | null;
  n_holdings_active: number | null;
}

export interface FilerConcentrationSummary {
  n_periods: number;
  start_teo: string;
  end_teo: string;
  latest: FilerConcentrationLatest;
  median: {
    effective_n: number | null;
    top5_weight_sum: number | null;
    top10_weight_sum: number | null;
    weight_hhi: number | null;
  };
}

/**
 * Median + latest quarter-end concentration from ``ds_portfolio.zarr``.
 * Null when the filer has no portfolio panel in the date window.
 *
 * Not independently cached: it's a cheap in-memory median/reduce over
 * `readFilerPortfolioSeries`, which is already Redis-cached — a second
 * cache layer here would just add a redundant Redis round-trip for no
 * additional GCS savings.
 */
export async function readFilerConcentrationSummary(
  bwFilerId: string,
  options: FundPortfolioOptions = {},
): Promise<FilerConcentrationSummary | null> {
  const rows = await readFilerPortfolioSeries(bwFilerId, options);
  if (rows.length === 0) return null;

  const latest = rows[rows.length - 1]!;
  return {
    n_periods: rows.length,
    start_teo: rows[0]!.teo,
    end_teo: latest.teo,
    latest: {
      teo: latest.teo,
      effective_n: latest.effective_n,
      top5_weight_sum: latest.top5_weight_sum,
      top10_weight_sum: latest.top10_weight_sum,
      weight_hhi: latest.weight_hhi,
      n_holdings_active: latest.n_holdings_active,
    },
    median: {
      effective_n: medianFinite(rows.map((r) => r.effective_n)),
      top5_weight_sum: medianFinite(rows.map((r) => r.top5_weight_sum)),
      top10_weight_sum: medianFinite(rows.map((r) => r.top10_weight_sum)),
      weight_hhi: medianFinite(rows.map((r) => r.weight_hhi)),
    },
  };
}

const FILER_RETURNS_VARS = [
  "portfolio_gross_return",
  "portfolio_market_return",
  "portfolio_sector_return",
  "portfolio_subsector_return",
  "portfolio_style_return",
  "portfolio_idiosyncratic_return",
] as const;

/** One monthly row from filer ``ds_returns_monthly.zarr`` (D.8.22, v4 cascade D.8.38). */
export interface FilerMonthlyReturnRow {
  teo: string;
  /** The month's returns are withheld (null) while they are being rebuilt. */
  withheld?: true;
  portfolio_gross_return: number | null;
  portfolio_market_return: number | null;
  portfolio_sector_return: number | null;
  portfolio_subsector_return: number | null;
  /** v4 cascade (D.8.38): size+value style increment, diagnostic. */
  portfolio_style_return: number | null;
  /** v4 cascade (D.8.38): stock-specific residual, net of style. */
  portfolio_idiosyncratic_return: number | null;
}

export interface FilerVarianceSharesBlock {
  market: number | null;
  sector: number | null;
  subsector: number | null;
  /** v4 cascade (D.8.38): size+value style variance share. */
  style: number | null;
  residual: number | null;
}

export interface FilerReturnsDecomposition {
  n_periods: number;
  /** First and last month behind the recent variance shares: the store's last 12 rows, whatever window was asked for. */
  recent_window: [start: string, end: string];
  rows: FilerMonthlyReturnRow[];
  variance_shares_full: FilerVarianceSharesBlock | null;
  variance_shares_recent: FilerVarianceSharesBlock | null;
  waterfall_latest_month: Partial<
    Record<
      | "portfolio_gross_return"
      | "portfolio_market_return"
      | "portfolio_sector_return"
      | "portfolio_subsector_return"
      | "portfolio_style_return"
      | "portfolio_idiosyncratic_return",
      number
    >
  > | null;
}

function filerVarianceSharesFromAttrs(attrs: Record<string, unknown>): {
  full: FilerVarianceSharesBlock | null;
  recent: FilerVarianceSharesBlock | null;
} {
  const num = (k: string): number | null => {
    const v = attrs[k];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const full: FilerVarianceSharesBlock = {
    market: num("adjusted_l1_market_er"),
    sector: num("adjusted_l2_sector_er"),
    subsector: num("adjusted_l3_subsector_er"),
    style: num("adjusted_style_er"),
    residual: num("adjusted_l3_residual_er"),
  };
  const recent: FilerVarianceSharesBlock = {
    market: num("adjusted_recent_l1_market_er"),
    sector: num("adjusted_recent_l2_sector_er"),
    subsector: num("adjusted_recent_l3_subsector_er"),
    style: num("adjusted_recent_style_er"),
    residual: num("adjusted_recent_l3_residual_er"),
  };
  const hasAny = (v: FilerVarianceSharesBlock) =>
    v.market != null || v.sector != null || v.subsector != null ||
    v.style != null || v.residual != null;
  return {
    full: hasAny(full) ? full : null,
    recent: hasAny(recent) ? recent : null,
  };
}

function waterfallLatestFromSlices(
  teos: string[],
  slices: Record<(typeof FILER_RETURNS_VARS)[number], (number | null)[] | null>,
): FilerReturnsDecomposition["waterfall_latest_month"] {
  const n = teos.length;
  if (n === 0) return null;
  let idx: number | null = null;
  for (let i = n - 1; i >= 0; i--) {
    const g = slices.portfolio_gross_return?.[i];
    if (g != null && Number.isFinite(g)) {
      idx = i;
      break;
    }
  }
  if (idx == null) return null;
  const keys = [
    "portfolio_gross_return",
    "portfolio_market_return",
    "portfolio_sector_return",
    "portfolio_subsector_return",
    "portfolio_style_return",
    "portfolio_idiosyncratic_return",
  ] as const;
  const out: Partial<
    Record<(typeof keys)[number], number>
  > = {};
  for (const k of keys) {
    const v = slices[k]?.[idx];
    if (v != null && Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Monthly L3 portfolio decomposition for a filer from ``ds_returns_monthly.zarr``.
 * Null when zarr is missing or the date window is empty.
 */
export async function readFilerReturnsDecomposition(
  bwFilerId: string,
  options: FundPortfolioOptions = {},
): Promise<FilerReturnsDecomposition | null> {
  const ck = generateCacheKey("funds_zarr", "filer_returns_decomposition", {
    filer: bwFilerId,
    start: options.startDate ?? "",
    end: options.endDate ?? "",
    // v2 (2026-10-06): ds_returns_monthly was republished after the 10-04 rebuild (Funds_DAG #210); entries cached
    // from the 2026-09-13 copy must not be served. v4: recent_window.
    v: 4,
  });
  const dec = await withZarrCache(
    ck,
    () => computeFilerReturnsDecomposition(bwFilerId, options),
    { emptyValue: null },
  );
  return dec && withholdFilerMonths(bwFilerId, dec);
}

async function computeFilerReturnsDecomposition(
  bwFilerId: string,
  options: FundPortfolioOptions,
): Promise<FilerReturnsDecomposition | null> {
  const grp = await openFilerZarrGroup(bwFilerId, "ds_returns_monthly.zarr");
  if (!grp) return null;

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;

  let t0 = 0;
  let t1 = teos.length;
  if (options.startDate) {
    while (t0 < t1 && teos[t0]! < options.startDate) t0++;
  }
  if (options.endDate) {
    while (t1 > t0 && teos[t1 - 1]! > options.endDate) t1--;
  }
  if (t0 >= t1) return null;

  const series = await Promise.all(
    FILER_RETURNS_VARS.map(async (varName) => ({
      name: varName,
      data: await readFloatSlice1d(grp, varName, t0, t1),
    })),
  );

  const slices: Record<(typeof FILER_RETURNS_VARS)[number], (number | null)[] | null> = {
    portfolio_gross_return: null,
    portfolio_market_return: null,
    portfolio_sector_return: null,
    portfolio_subsector_return: null,
    portfolio_style_return: null,
    portfolio_idiosyncratic_return: null,
  };
  for (const s of series) {
    if (s.name in slices) {
      slices[s.name as keyof typeof slices] = s.data;
    }
  }

  const trimmedTeos = teos.slice(t0, t1);
  const rows: FilerMonthlyReturnRow[] = [];
  for (let i = 0; i < t1 - t0; i++) {
    rows.push({
      teo: trimmedTeos[i]!,
      portfolio_gross_return: slices.portfolio_gross_return?.[i] ?? null,
      portfolio_market_return: slices.portfolio_market_return?.[i] ?? null,
      portfolio_sector_return: slices.portfolio_sector_return?.[i] ?? null,
      portfolio_subsector_return: slices.portfolio_subsector_return?.[i] ?? null,
      portfolio_style_return: slices.portfolio_style_return?.[i] ?? null,
      portfolio_idiosyncratic_return: slices.portfolio_idiosyncratic_return?.[i] ?? null,
    });
  }

  const attrs = (grp.attrs ?? {}) as Record<string, unknown>;
  const { full, recent } = filerVarianceSharesFromAttrs(attrs);

  return {
    n_periods: rows.length,
    recent_window: [teos[Math.max(0, teos.length - 12)]!, teos[teos.length - 1]!],
    rows,
    variance_shares_full: full,
    variance_shares_recent: recent,
    waterfall_latest_month: waterfallLatestFromSlices(trimmedTeos, slices),
  };
}

/**
 * Latest hedge sleeve for a filer from ``ds_hedge.zarr``: a rolling
 * regression of the filer's own returns on the ETFs, `diversified` view
 * (RMAPI-17; Conrad 2026-12-09). Filers publish no ``ds_hr.zarr``, so the
 * holdings basis funds use is not available for them.
 */
export async function readFilerHedgeLatest(
  bwFilerId: string,
): Promise<FundHedgeSnapshot | null> {
  const ck = generateCacheKey("funds_zarr", "filer_hedge_latest_v3", { filer: bwFilerId });
  return withZarrCache(ck, () => computeFilerHedgeLatest(bwFilerId), {
    emptyValue: null,
  });
}

/** Regression variant served for filer hedges. */
export const FILER_HEDGE_VIEW = "diversified";

/** Read one teo of a float var whose first dim is teo; `rest` indexes the other dims. */
async function readFloatAtTeoIndexed(
  grp: Group<Readable>,
  varName: string,
  teoIdx: number,
  rest: (number | null)[],
): Promise<(number | null)[] | null> {
  try {
    const arr = await open.v2(grp.resolve(varName), { kind: "array" });
    const ch = await get(arr, [teoIdx, ...rest]);
    const d = (ch as { data?: unknown } | number | null) ?? null;
    if (typeof d === "number") return [Number.isFinite(d) ? d : null];
    const data = (d as { data?: unknown } | null)?.data;
    if (data instanceof Float32Array || data instanceof Float64Array) {
      return Array.from(data, (x) => (Number.isFinite(x) ? x : null));
    }
    return null;
  } catch (err) {
    if (err instanceof NodeNotFoundError || err instanceof KeyError) return null;
    throw err;
  }
}

async function computeFilerHedgeLatest(
  bwFilerId: string,
): Promise<FundHedgeSnapshot | null> {
  const grp = await openFilerZarrGroup(bwFilerId, "ds_hedge.zarr");
  if (!grp) return null;

  const [teos, layers, views, etfs] = await Promise.all([
    readTeoStrings(grp),
    readStringVarStrings(grp, "layer"),
    readStringVarStrings(grp, "view"),
    readStringVarStrings(grp, "etf"),
  ]);
  if (!teos?.length || !layers?.length || !views?.length || !etfs?.length) return null;
  const viewIdx = views.indexOf(FILER_HEDGE_VIEW);
  if (viewIdx < 0) return null;
  const nL = layers.length;
  const nE = etfs.length;

  // Latest teo with any finite ratio. Teos before the first full training
  // window are all-NaN.
  let teoIdx = -1;
  let row: (number | null)[] | null = null;
  for (let i = teos.length - 1; i >= Math.max(0, teos.length - MAX_EMPTY_TAIL_TEOS); i--) {
    row = await readFloatAtTeoIndexed(grp, "hedge_ratio", i, [null, null, viewIdx]);
    if (row && row.length === nL * nE && row.some((v) => v != null)) {
      teoIdx = i;
      break;
    }
  }
  if (teoIdx < 0 || !row) return null;

  // hedge_ratio is (teo, layer, etf, view): the slice is layer-major.
  const legs: Record<string, HedgeLeg[]> = { L1: [], L2: [], L3: [] };
  for (let l = 0; l < nL; l++) {
    const name = layers[l]!;
    if (!(name in legs)) continue;
    for (let e = 0; e < nE; e++) {
      const v = row[l * nE + e];
      if (v != null) legs[name]!.push({ etf: etfs[e]!, hr: v });
    }
  }
  if (legs.L1!.length === 0 && legs.L2!.length === 0 && legs.L3!.length === 0) return null;

  const [oos, layerR2, unhedgeable, alpha, nObs] = await Promise.all([
    readFloatAtTeoIndexed(grp, "oos_r2", teoIdx, [viewIdx]),
    readFloatAtTeoIndexed(grp, "layer_explained_r2", teoIdx, [null, viewIdx]),
    readFloatAtTeoIndexed(grp, "unhedgeable_vol", teoIdx, []),
    readFloatAtTeoIndexed(grp, "alpha_annualized", teoIdx, []),
    readFloatAtTeoIndexed(grp, "n_obs_train", teoIdx, []),
  ]);
  const r2At = (name: string) => {
    const i = layers.indexOf(name);
    return i >= 0 ? (layerR2?.[i] ?? null) : null;
  };
  const attrs = (grp.attrs ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => {
    const n = Number(v);
    return v != null && v !== "" && Number.isFinite(n) ? n : null;
  };

  return {
    teo: teos[teoIdx]!,
    holdings_teo: null,
    L1: legs.L1!,
    L2: legs.L2!,
    L3: legs.L3!,
    basis: "returns_regression",
    view: FILER_HEDGE_VIEW,
    fit: {
      oos_r2: oos?.[0] ?? null,
      layer_explained_r2: { L1: r2At("L1"), L2: r2At("L2"), L3: r2At("L3") },
      unhedgeable_vol: unhedgeable?.[0] ?? null,
      alpha_annualized: alpha?.[0] ?? null,
      n_obs_train: nObs?.[0] ?? null,
      window_days: num(attrs.window_days),
      oos_horizon_days: num(attrs.oos_horizon_days),
    },
  };
}

// ---------------------------------------------------------------------------
// Synthetic composite entities — bw_synth_id/{BW-SYNTH-*}/ds_ph.zarr
//
// Same holdings schema as filers (coords symbol = bw_sym_id, teo; data_var
// adj_mv) plus self-describing group attrs (recipe JSON, recipe_hash,
// weight_basis, ontology_version, layer_depth) and per-teo composition
// coverage vars. No registry row exists — the zarr is the source of truth.
// ---------------------------------------------------------------------------

/** Composition coverage at one teo — how much of the recipe is materialized. */
export interface SyntheticEntityCoverage {
  mapped_weight_frac: number | null;
  child_coverage: number | null;
  effective_coverage: number | null;
  n_children: number | null;
}

export interface SyntheticEntityMeta {
  /** Latest teo in the holdings panel (YYYY-MM-DD). */
  teo: string;
  /** Display handle from the zarr attrs (`plan_id`). */
  name: string | null;
  /** Parsed `recipe` attr — self-describing composition spec. */
  recipe: Record<string, unknown> | null;
  recipe_hash: string | null;
  weight_basis: string | null;
  ontology_version: string | null;
  layer_depth: number | null;
  /** Coverage vars at the latest teo. */
  coverage: SyntheticEntityCoverage;
}

/**
 * Entity metadata for a synthetic composite, read from its `ds_ph.zarr`
 * group attrs + latest-teo coverage vars. Null when the id is not a
 * synthetic id or the store is missing/empty.
 */
export async function readSyntheticEntityMeta(
  bwSynthId: string,
): Promise<SyntheticEntityMeta | null> {
  if (!isSyntheticEntityId(bwSynthId)) return null;
  const ck = generateCacheKey("funds_zarr", "synth_entity_meta", {
    id: bwSynthId,
  });
  return withZarrCache(ck, () => computeSyntheticEntityMeta(bwSynthId), {
    emptyValue: null,
  });
}

async function computeSyntheticEntityMeta(
  bwSynthId: string,
): Promise<SyntheticEntityMeta | null> {
  const grp = await openFilerZarrGroup(bwSynthId, "ds_ph.zarr");
  if (!grp) return null;

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const teoIdx = teos.length - 1;

  const attrs = (grp.attrs ?? {}) as Record<string, unknown>;
  const str = (k: string): string | null =>
    typeof attrs[k] === "string" ? (attrs[k] as string) : null;
  const num = (k: string): number | null =>
    typeof attrs[k] === "number" && Number.isFinite(attrs[k] as number)
      ? (attrs[k] as number)
      : null;

  let recipe: Record<string, unknown> | null = null;
  const rawRecipe = str("recipe");
  if (rawRecipe) {
    try {
      const parsed: unknown = JSON.parse(rawRecipe);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        recipe = parsed as Record<string, unknown>;
      }
    } catch {
      // malformed recipe attr → surface null rather than fail the read
    }
  }

  const [mapped, child, effective, nChildren] = await Promise.all([
    readFloatSlice1d(grp, "mapped_weight_frac", teoIdx, teoIdx + 1),
    readFloatSlice1d(grp, "child_coverage", teoIdx, teoIdx + 1),
    readFloatSlice1d(grp, "effective_coverage", teoIdx, teoIdx + 1),
    readFloatSlice1d(grp, "n_children", teoIdx, teoIdx + 1),
  ]);

  return {
    teo: teos[teoIdx]!,
    name: str("plan_id"),
    recipe,
    recipe_hash: str("recipe_hash"),
    weight_basis: str("weight_basis"),
    ontology_version: str("ontology_version"),
    layer_depth: num("layer_depth"),
    coverage: {
      mapped_weight_frac: mapped?.[0] ?? null,
      child_coverage: child?.[0] ?? null,
      effective_coverage: effective?.[0] ?? null,
      n_children: nChildren?.[0] ?? null,
    },
  };
}

// ===========================================================================
// ETF SPONSOR HOLDINGS READERS (canonical PortfolioSurface, MASTER_BACKLOG L.6 / D.9)
//
// Per-ETF stores live under bw_etf_id/{BW-ETF-...}/ — same internal helpers,
// different path prefix. ds_ph.zarr schema matches the per-fund layout
// (coords symbol = bw_sym_id, teo; data_vars adj_mv, has_new_data, aum_reported,
// aum_erm3) with one addition: an `availability_date` coordinate aligned to
// `teo` (the tradeable/observable axis is explicit from day one — see
// docs/architecture/CANONICAL_INTELLIGENCE_OBJECTS.md §3 / §9). teo_frequency
// is `daily` here (vs `monthly` for funds, `quarterly` for 13F filers). Only
// the in-ERM3 sleeve is materialized (cash / unresolvable lines are dropped,
// same as the fund path), so every returned holding is in-ERM3 by construction.
// ===========================================================================

/** ticker → bw_etf_id. The catalog first: a renamed fund keeps its first id (SPYM is BW-ETF-SPLG). */
export function tickerToBwEtfId(ticker: string): string {
  return lookupEtfTicker(ticker) ?? `BW-ETF-${ticker.trim().toUpperCase()}`;
}

async function openEtfZarrGroup(
  bwEtfId: string,
  basename: string,
): Promise<Group<Readable> | null> {
  // ETFs domain tree (Funds_DAG #76): ERM3_ETFs/… when ZARR_ETFS_GCS_PREFIX
  // is set, else the shared funds prefix.
  return openZarrGroupAt(
    `bw_etf_id/${bwEtfId}/${basename}`,
    "ZARR_ETFS_GCS_PREFIX",
  );
}

/**
 * Whether each ETF holds anything we cover on the last date of its store — the rule `/holdings` answers by.
 * `aum_erm3` there is above 0 exactly when a holding is. `null` = could not be read; callers keep what they knew.
 */
export async function readEtfCurrentHoldingsFlags(
  bwEtfIds: readonly string[],
): Promise<Record<string, boolean | null>> {
  const ids = [...new Set(bwEtfIds)].sort();
  const ck = generateCacheKey("funds_zarr", "etf_current_holdings", { ids: ids.join(",") });
  return withZarrCache(
    ck,
    async () => {
      const out: Record<string, boolean | null> = {};
      const queue = [...ids];
      const worker = async () => {
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
          out[id] = await readEtfHoldsAnything(id).catch(() => null);
        }
      };
      await Promise.all(Array.from({ length: ETF_FLAG_CONCURRENCY }, worker));
      return out;
    },
    {
      emptyValue: {},
      ttl: FUNDS_ZARR_DAILY_SURFACE_TTL,
      cacheable: (flags) => Object.values(flags).every((v) => v !== null),
    },
  );
}

const ETF_FLAG_CONCURRENCY = 32;

async function readEtfHoldsAnything(bwEtfId: string): Promise<boolean | null> {
  const grp = await openEtfZarrGroup(bwEtfId, "ds_ph.zarr");
  if (!grp) return null;
  const arr = await open.v2(grp.resolve("aum_erm3"), { kind: "array" });
  const n = arr.shape[0];
  if (!n) return false;
  const value = decodeNumericCells((await get(arr, [slice(n - 1, n)]))?.data)?.[0];
  return value != null && value > 0;
}

export interface EtfHolding {
  bw_sym_id: string;
  adj_mv: number;
  /** Fraction of `aum_erm3` (the in-ERM3 denominator). Null when AUM is null/0. */
  weight: number | null;
}

export interface EtfHoldingsSnapshot {
  portfolio_id: string;
  ticker: string;
  source_kind: "etf";
  teo_frequency: "daily";
  sponsor: string | null;
  /** Economic-truth axis: the sponsor's "Fund Holdings as of" date (= latest teo). */
  report_date: string;
  /** Tradeable/observable axis: when that holdings file was first observed. May be null. */
  availability_date: string | null;
  aum_reported: number | null;
  aum_erm3: number | null;
  /** Value of every row in the sponsor's file on `coverage_as_of`, matched or not. */
  listed_value: number | null;
  /** Matched value / listed_value, both on `coverage_as_of` (`aum_erm3` above is on `report_date`). Null when not measurable. */
  coverage_pct: number | null;
  /** Date the coverage was measured: `report_date`, or the last date before it with a sponsor file. */
  coverage_as_of: string | null;
  n_holdings_returned: number;
  n_total_holdings: number;
  holdings: EtfHolding[];
}

/**
 * Matched share of an ETF's listed book. `aum_reported` is not the denominator: on sponsor-file dates it leaves
 * out most unmatched rows, so it overstates coverage (EFA read 0.98 with 28% of the book matched). `listed_value`
 * is the whole file and is NaN on forward-filled dates, so both sides come from the last date that has it. The
 * ratio is not capped: a book with a negative listed row can read slightly above 1.
 */
export async function etfListedCoverage(
  teos: readonly string[],
  listedValue: readonly (number | null)[] | null,
  matchedAt: (teoIdx: number) => Promise<number | null>,
): Promise<{ listed_value: number | null; coverage_pct: number | null; coverage_as_of: string | null }> {
  let i = teos.length - 1;
  while (i >= 0 && listedValue?.[i] == null) i--;
  if (i < 0) return { listed_value: null, coverage_pct: null, coverage_as_of: null };
  const listed = listedValue![i]!;
  const matched = await matchedAt(i);
  return {
    listed_value: listed,
    coverage_pct: matched != null && listed > 0 ? matched / listed : null,
    coverage_as_of: teos[i]!,
  };
}

/**
 * Top-N current holdings at the latest teo for an ETF (by ticker). Default n=25.
 * Returns null when the ETF has no zarr or no positive holdings.
 *
 * Symmetric to `readFundHoldingsTopN` but reads `bw_etf_id/...` and surfaces the
 * canonical-surface metadata (source_kind, teo_frequency, report_date vs
 * availability_date, sponsor) alongside the holdings.
 */
export async function readEtfHoldingsTopN(
  ticker: string,
  n = 25,
): Promise<EtfHoldingsSnapshot | null> {
  const bwEtfId = tickerToBwEtfId(ticker);
  const safeN = Math.min(Math.max(n, 1), 1000);
  const ck = generateCacheKey("funds_zarr", "etf_holdings_top", {
    etf: bwEtfId,
    n: safeN,
    coverage: "listed_value",
  });
  const snapshot = await withZarrCache(
    ck,
    () => computeEtfHoldingsTopN(ticker, bwEtfId, safeN),
    { emptyValue: null, ttl: FUNDS_ZARR_DAILY_SURFACE_TTL },
  );
  if (!snapshot) return null;
  // Scrub outside the cache boundary — see readFundHoldingsTopN.
  return {
    ...snapshot,
    // A renamed fund's two tickers share one cached snapshot; answer with the one asked for.
    ticker: ticker.trim().toUpperCase(),
    holdings: await applyScrubToHoldings(snapshot.holdings),
  };
}

async function computeEtfHoldingsTopN(
  ticker: string,
  bwEtfId: string,
  safeN: number,
): Promise<EtfHoldingsSnapshot | null> {
  const grp = await openEtfZarrGroup(bwEtfId, "ds_ph.zarr");
  if (!grp) return null;

  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;

  const teoIdx = teos.length - 1;
  const teo = teos[teoIdx]!;

  const [adjMv, aumReported, latestMatched, listedValue, availStrings] = await Promise.all([
    readFloatAtTeo(grp, "adj_mv", teoIdx, symbols.length),
    readScalarAtTeo(grp, "aum_reported", teoIdx),
    // Throws on a transport error, so a failed read is never cached as "no coverage".
    readOptionalNumericScalarAtTeo(grp, "aum_erm3", teoIdx),
    readFloatSlice1d(grp, "listed_value", 0, teos.length),
    readDatetimeVarStrings(grp, "availability_date"),
  ]);
  if (!adjMv) return null;
  const aumErm3 = latestMatched ?? null;

  const groupAttrs = (grp.attrs ?? {}) as Record<string, unknown>;
  const sponsor = typeof groupAttrs.sponsor === "string" ? groupAttrs.sponsor : null;

  const holdings: EtfHolding[] = [];
  for (let i = 0; i < adjMv.length; i++) {
    const v = adjMv[i];
    if (v != null && v > 0) {
      holdings.push({
        bw_sym_id: symbols[i]!,
        adj_mv: v,
        weight: aumErm3 != null && aumErm3 > 0 ? v / aumErm3 : null,
      });
    }
  }
  if (holdings.length === 0) return null;
  holdings.sort((a, b) => b.adj_mv - a.adj_mv);

  const availability_date =
    availStrings && availStrings[teoIdx] ? availStrings[teoIdx]! : null;
  const coverage = await etfListedCoverage(teos, listedValue, async (i) =>
    i === teoIdx ? aumErm3 : ((await readOptionalNumericScalarAtTeo(grp, "aum_erm3", i)) ?? null),
  );

  const top = holdings.slice(0, safeN);
  return {
    portfolio_id: bwEtfId,
    ticker: ticker.trim().toUpperCase(),
    source_kind: "etf",
    teo_frequency: "daily",
    sponsor,
    report_date: teo,
    availability_date,
    aum_reported: aumReported,
    aum_erm3: aumErm3,
    ...coverage,
    n_holdings_returned: Math.min(safeN, holdings.length),
    n_total_holdings: holdings.length,
    holdings: top,
  };
}

// ===========================================================================
// BENCHMARK READERS — canonical PortfolioSurface, source_kind=benchmark (L.8)
//
// Per the Option-3 design (CANONICAL_INTELLIGENCE_OBJECTS.md §9): a benchmark is
// a PortfolioSurface with source_kind=benchmark carrying a serialized
// BenchmarkContext (the immutable definition). Per-benchmark stores live under
// bw_bench_id/{BW-BENCH-...}/ds_ph.zarr — same (symbol, teo) layout as the other
// surfaces, but `adj_mv` is the normalized in-ERM3 weight (each teo column sums
// to ~1.0), not dollars. The BenchmarkContext JSON is the group attr
// `benchmark_context`. v1 catalog: BW-BENCH-SPY (index_proxy ← IVV),
// BW-BENCH-EQ70-30 (blend 70% IWB + 30% IWM).
// ===========================================================================

/**
 * Resolve a `benchmark=` string (alias or `bw_bench_id`) → `bw_bench_id`, or null.
 *
 * Backed by the committed cross-repo mirror at `mcp/data/benchmark_master.json`
 * (generated from `Funds_DAG/configs/benchmark_universe.yaml` via
 * `Funds_DAG/scripts/export_benchmark_master_json.py` — same pattern as the
 * OpenAPI/capabilities mirror). Adding a benchmark is one-touch on the YAML —
 * regenerate the JSON and commit it; no edits to this file are needed.
 *
 * Degrades safely: if the mirror is missing/empty, only `BW-BENCH-*` ids pass
 * through (aliases return null).
 */
export function resolveBenchmarkId(input: string): string | null {
  const s = (input ?? "").trim();
  if (!s) return null;
  if (s.toUpperCase().startsWith("BW-BENCH-")) return s.toUpperCase();
  return lookupBenchmarkAlias(s);
}

/** Resolve a fit-subject string: a BW-* portfolio id as-is, else an ETF ticker → BW-ETF-{TICKER}. */
export function resolveSubjectId(input: string): string {
  const s = (input ?? "").trim();
  return s.toUpperCase().startsWith("BW-") ? s.toUpperCase() : tickerToBwEtfId(s);
}

async function openBenchmarkZarrGroup(
  bwBenchId: string,
  basename: string,
): Promise<Group<Readable> | null> {
  // Benchmarks domain tree (Funds_DAG #76): ERM3_Reference/… when
  // ZARR_BENCH_GCS_PREFIX is set, else the shared funds prefix.
  return openZarrGroupAt(
    `bw_bench_id/${bwBenchId}/${basename}`,
    "ZARR_BENCH_GCS_PREFIX",
  );
}

/** Dispatch a portfolio_id to its ds_*.zarr group by prefix (fund / filer / ETF / benchmark). */
async function openSurfaceGroup(
  portfolioId: string,
  basename: string,
): Promise<Group<Readable> | null> {
  const id = portfolioId.toUpperCase();
  if (id.startsWith("BW-FUND-")) return openFundZarrGroup(id, basename);
  if (id.startsWith("BW-FILER-")) return openFilerZarrGroup(id, basename);
  if (id.startsWith("BW-ETF-")) return openEtfZarrGroup(id, basename);
  if (id.startsWith("BW-BENCH-")) return openBenchmarkZarrGroup(id, basename);
  return null;
}

const _BENCH_PORTFOLIO_KIND: Record<string, string> = {
  "BW-FUND-": "fund",
  "BW-FILER-": "filer_13f",
  "BW-ETF-": "etf",
  "BW-BENCH-": "benchmark",
};

function _portfolioSourceKind(portfolioId: string): string {
  const id = portfolioId.toUpperCase();
  for (const [pfx, kind] of Object.entries(_BENCH_PORTFOLIO_KIND)) {
    if (id.startsWith(pfx)) return kind;
  }
  return "unknown";
}

interface SurfaceWeightVector {
  portfolio_id: string;
  source_kind: string;
  teo: string;
  /** symbol → in-ERM3 weight (Σ adj_mv normalized to 1; positive entries only). */
  weights: Map<string, number>;
}

/**
 * Read a portfolio surface's normalized weight vector at the latest teo
 * (or the latest teo ≤ `asOfTeo`). Works for fund / 13F filer / ETF / benchmark
 * ids. Returns null when the surface is missing or has no usable teo.
 *
 * Deliberately NOT Redis-cached here: `weights` is a `Map`, which does not
 * round-trip through JSON (Upstash/`JSON.stringify` serializes a Map to
 * `"{}"`), and this function is only called internally (twice per
 * `computeBenchmarkFit` call — subject + benchmark), never directly by an
 * API route. `computeBenchmarkFit` caches its fully plain-JSON result
 * instead, which covers the same GCS round-trips for repeat requests.
 */
export async function readSurfaceWeightVector(
  portfolioId: string,
  opts: { asOfTeo?: string } = {},
): Promise<SurfaceWeightVector | null> {
  const grp = await openSurfaceGroup(portfolioId, "ds_ph.zarr");
  if (!grp) return null;
  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;

  let teoIdx = teos.length - 1;
  if (opts.asOfTeo) {
    teoIdx = -1;
    for (let i = teos.length - 1; i >= 0; i--) {
      if ((teos[i] ?? "") <= opts.asOfTeo) { teoIdx = i; break; }
    }
    if (teoIdx < 0) return null;
  }
  const adj = await readFloatAtTeo(grp, "adj_mv", teoIdx, symbols.length);
  if (!adj) return null;
  let total = 0;
  for (const v of adj) if (v != null && v > 0) total += v;
  const weights = new Map<string, number>();
  if (total > 0) {
    for (let i = 0; i < adj.length; i++) {
      const v = adj[i];
      if (v != null && v > 0) weights.set(symbols[i]!, v / total);
    }
  }
  if (weights.size === 0) return null;
  return { portfolio_id: portfolioId.toUpperCase(), source_kind: _portfolioSourceKind(portfolioId), teo: teos[teoIdx]!, weights };
}

export interface BenchmarkSnapshot {
  benchmark_context_id: string;
  name: string;
  benchmark_kind: string;
  source_kind: "benchmark";
  teo_frequency: string;
  /** Economic-truth axis: the benchmark surface's latest teo. */
  report_date: string;
  /** Tradeable/observable axis: when that snapshot was first observed. May be null. */
  availability_date: string | null;
  /** The full serialized BenchmarkContext (methodology, rebalance schedule, proxy/components, …). */
  benchmark_context: Record<string, unknown> | null;
  n_constituents: number;
  top_constituents: { bw_sym_id: string; weight: number }[];
}

/**
 * Read a benchmark's surface snapshot by bw_bench_id *or* alias (e.g. "SPY").
 * Returns null when the alias doesn't resolve or the surface is missing.
 */
export async function readBenchmarkSurface(
  idOrAlias: string,
  n = 25,
): Promise<BenchmarkSnapshot | null> {
  const bwBenchId = resolveBenchmarkId(idOrAlias);
  if (!bwBenchId) return null;

  const safeN = Math.min(Math.max(n, 1), 1000);
  const ck = generateCacheKey("funds_zarr", "benchmark_surface", {
    bench: bwBenchId,
    n: safeN,
  });
  return withZarrCache(ck, () => computeBenchmarkSurface(bwBenchId, safeN), {
    emptyValue: null,
    ttl: FUNDS_ZARR_DAILY_SURFACE_TTL,
  });
}

async function computeBenchmarkSurface(
  bwBenchId: string,
  safeN: number,
): Promise<BenchmarkSnapshot | null> {
  const grp = await openBenchmarkZarrGroup(bwBenchId, "ds_ph.zarr");
  if (!grp) return null;
  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;
  const teoIdx = teos.length - 1;

  const [adj, availStrings] = await Promise.all([
    readFloatAtTeo(grp, "adj_mv", teoIdx, symbols.length),
    readDatetimeVarStrings(grp, "availability_date"),
  ]);
  if (!adj) return null;

  const attrs = (grp.attrs ?? {}) as Record<string, unknown>;
  let ctx: Record<string, unknown> | null = null;
  if (typeof attrs.benchmark_context === "string") {
    try { ctx = JSON.parse(attrs.benchmark_context); } catch { ctx = null; }
  }
  const cons: { bw_sym_id: string; weight: number }[] = [];
  let total = 0;
  for (const v of adj) if (v != null && v > 0) total += v;
  for (let i = 0; i < adj.length; i++) {
    const v = adj[i];
    if (v != null && v > 0) cons.push({ bw_sym_id: symbols[i]!, weight: total > 0 ? v / total : v });
  }
  cons.sort((a, b) => b.weight - a.weight);

  return {
    benchmark_context_id: bwBenchId,
    name: typeof attrs.name === "string" ? attrs.name : bwBenchId,
    benchmark_kind: typeof attrs.benchmark_kind === "string" ? attrs.benchmark_kind : (ctx?.benchmark_kind as string) ?? "index_proxy",
    source_kind: "benchmark",
    teo_frequency: typeof attrs.teo_frequency === "string" ? attrs.teo_frequency : "daily",
    report_date: teos[teoIdx]!,
    availability_date: availStrings && availStrings[teoIdx] ? availStrings[teoIdx]! : null,
    benchmark_context: ctx,
    n_constituents: cons.length,
    top_constituents: cons.slice(0, safeN),
  };
}

export interface BenchmarkFitProvenance {
  /** ff_own: which cap variable the endogenous benchmark was built from. */
  cap_var?: string;
  /** ff_own: share of the subject's weight with a valid cap (rest dropped + counted). */
  cap_coverage?: number;
  /** ff_own: teo of the cap cross-section used (latest ≤ the subject's teo). */
  caps_as_of?: string;
  /** ff_own: held symbols dropped for a missing/invalid cap. */
  n_cap_dropped?: number;
  /** cell: the 9-box slug + the cell surface teo the MV weights were taken at. */
  cell_slug?: string;
  cell_teo?: string;
}

export interface BenchmarkFitResult {
  fit_schema_version: string;
  subject_id: string;
  subject_source_kind: string;
  benchmark_context_id: string;
  benchmark_name: string;
  /** static = bw_bench_id surface; ff_own = own-holdings cap benchmark; cell = 9-box style cell. */
  benchmark_kind: "static" | "ff_own" | "cell";
  subject_teo: string;
  benchmark_teo: string;
  n_subject_holdings: number;
  n_benchmark_constituents: number;
  n_overlap: number;
  active_share: number;
  active_weight_rms: number;       // a coarse tracking-error proxy
  weight_in_benchmark: number;     // share of the subject that overlaps the benchmark
  benchmark_coverage: number;      // share of the benchmark the subject touches
  top_overweights: { bw_sym_id: string; subject_weight: number; benchmark_weight: number; active_weight: number }[];
  top_underweights: { bw_sym_id: string; subject_weight: number; benchmark_weight: number; active_weight: number }[];
  /** Present for ff_own / cell benches; absent on plain static fits. */
  benchmark_provenance?: BenchmarkFitProvenance;
}

const BENCHMARK_FIT_SCHEMA_VERSION = "benchmark-fit/1.0";

/** Schema version for the custom-bench (ff_own / cell) + fan-out payloads. */
const BENCH_ACTIVE_SCHEMA_VERSION = "benchmark-fit/1.1";

/**
 * Fit a subject portfolio's weight vector against a benchmark surface.
 *   - `subjectId`: a BW-* portfolio id, or an ETF ticker (→ BW-ETF-{TICKER}).
 *   - `benchmarkIdOrAlias`: a bw_bench_id or alias ("SPY", "70/30", …).
 *   - `asOf`: optional YYYY-MM-DD upper bound on the subject's teo; the benchmark
 *     is then taken at its latest teo ≤ the subject's teo (knowledge-friendly).
 * Returns null when the benchmark alias doesn't resolve or either surface is missing.
 */
export async function computeBenchmarkFit(
  subjectId: string,
  benchmarkIdOrAlias: string,
  opts: { asOf?: string; topN?: number } = {},
): Promise<BenchmarkFitResult | null> {
  const bwBenchId = resolveBenchmarkId(benchmarkIdOrAlias);
  if (!bwBenchId) return null;
  const resolvedSubject = resolveSubjectId(subjectId);
  const topN = Math.min(Math.max(opts.topN ?? 10, 1), 100);

  // `readSurfaceWeightVector`'s Map-valued result isn't JSON-cacheable, so we
  // cache at this (already plain-JSON) boundary instead — see the "not
  // cached" note on `readSurfaceWeightVector` below. The cached payload
  // embeds the deploy-time schema-version constant, so the key must carry it
  // too: a version bump then cold-starts its own keyspace instead of serving
  // mixed shapes until the old entries expire.
  const ck = generateCacheKey("funds_zarr", "benchmark_fit", {
    subject: resolvedSubject,
    bench: bwBenchId,
    asOf: opts.asOf ?? "",
    topN,
    v: BENCHMARK_FIT_SCHEMA_VERSION,
  });
  const fit = await withZarrCache(
    ck,
    () => computeBenchmarkFitUncached(resolvedSubject, bwBenchId, topN, opts),
    { emptyValue: null, ttl: FUNDS_ZARR_DAILY_SURFACE_TTL },
  );
  return fit && servableFit(fit);
}

/** Throws when either side of a fit rests on withheld holdings. */
function servableFit(fit: BenchmarkFitResult): BenchmarkFitResult {
  if (isBookHeld(fit.subject_id, fit.subject_teo) || isNetWeightHeld(fit.subject_id, fit.subject_teo)) {
    throw fundWithheldError(fit.subject_id);
  }
  const p = fit.benchmark_provenance;
  if (p?.cell_slug && p.cell_teo && isStyleYearHeld(p.cell_slug, p.cell_teo)) throw new FundDataWithheldError("style");
  return fit;
}

async function computeBenchmarkFitUncached(
  resolvedSubject: string,
  bwBenchId: string,
  topN: number,
  opts: { asOf?: string },
): Promise<BenchmarkFitResult | null> {
  const subj = await readSurfaceWeightVector(resolvedSubject, { asOfTeo: opts.asOf });
  if (!subj) return null;
  // benchmark at its latest teo ≤ the subject's teo (never peek ahead)
  const bench = await readSurfaceWeightVector(bwBenchId, { asOfTeo: subj.teo });
  if (!bench) return null;

  const benchAttrs = await (async () => {
    const g = await openBenchmarkZarrGroup(bwBenchId, "ds_ph.zarr");
    return g ? ((g.attrs ?? {}) as Record<string, unknown>) : {};
  })();
  const stats = fitWeightVectors(subj.weights, bench.weights, topN);

  return {
    fit_schema_version: BENCHMARK_FIT_SCHEMA_VERSION,
    subject_id: resolvedSubject,
    subject_source_kind: subj.source_kind,
    benchmark_context_id: bwBenchId,
    benchmark_name: typeof benchAttrs.name === "string" ? benchAttrs.name : bwBenchId,
    benchmark_kind: "static",
    subject_teo: subj.teo,
    benchmark_teo: bench.teo,
    ...stats,
  };
}

/**
 * The canonical bench-active kernel (BWMACRO/docs/architecture/bench_active_signals.md):
 * `active_wt = w_book − w_bench` over the union of names, active share
 * (½·Σ|a|), active-weight RMS (coarse tracking-error proxy), overlap, and the
 * top-N over/underweights. Pure — shared by the static, ff_own, and cell
 * benchmark paths so all three serve the same math.
 */
function fitWeightVectors(
  subjectWeights: ReadonlyMap<string, number>,
  benchWeights: ReadonlyMap<string, number>,
  topN: number,
): Pick<
  BenchmarkFitResult,
  | "n_subject_holdings"
  | "n_benchmark_constituents"
  | "n_overlap"
  | "active_share"
  | "active_weight_rms"
  | "weight_in_benchmark"
  | "benchmark_coverage"
  | "top_overweights"
  | "top_underweights"
> {
  const allSyms = new Set<string>([...subjectWeights.keys(), ...benchWeights.keys()]);
  let activeAbs = 0, activeSq = 0, weightInBench = 0, benchCoverage = 0, nOverlap = 0;
  const active: { bw_sym_id: string; subject_weight: number; benchmark_weight: number; active_weight: number }[] = [];
  for (const s of allSyms) {
    const wp = subjectWeights.get(s) ?? 0; // allow-default: exposure - absent subject member has zero portfolio weight
    const wb = benchWeights.get(s) ?? 0; // allow-default: exposure - absent benchmark member has zero benchmark weight
    const a = wp - wb;
    activeAbs += Math.abs(a);
    activeSq += a * a;
    if (wp > 0 && wb > 0) { nOverlap++; weightInBench += wp; benchCoverage += wb; }
    active.push({ bw_sym_id: s, subject_weight: wp, benchmark_weight: wb, active_weight: a });
  }
  const over = active.filter((r) => r.active_weight > 0).sort((a, b) => b.active_weight - a.active_weight).slice(0, topN);
  const under = active.filter((r) => r.active_weight < 0).sort((a, b) => a.active_weight - b.active_weight).slice(0, topN);
  return {
    n_subject_holdings: subjectWeights.size,
    n_benchmark_constituents: benchWeights.size,
    n_overlap: nOverlap,
    active_share: 0.5 * activeAbs,
    active_weight_rms: Math.sqrt(activeSq),
    weight_in_benchmark: weightInBench,
    benchmark_coverage: benchCoverage,
    top_overweights: over,
    top_underweights: under,
  };
}

// ===========================================================================
// SURFACE PORTFOLIO READER — per-ETF / per-benchmark ds_portfolio (L.6/L.8)
//
// ETF and benchmark surfaces get the same L1/L2/L3 return decomposition funds
// have (Funds_DAG `surface_portfolios_zarr`): `<prefix>/{id}/ds_portfolio.zarr`,
// same (teo,) schema as the per-fund one (PORTFOLIO_VARS). The group attrs carry
// `source_kind`, `weight_basis` (v1: "latest_holdings_constant" — the factor
// profile of the surface's current composition over ERM3 monthly's full history;
// "time_varying" once a daily surface has accumulated months), and `teo_frequency`
// (always "monthly" — the decomposition is vs ds_erm3_monthly).
// ===========================================================================

export interface SurfacePortfolioRow {
  teo: string;
  portfolio_gross_return: number | null;
  portfolio_market_return: number | null;
  portfolio_sector_return: number | null;
  portfolio_subsector_return: number | null;
  portfolio_idiosyncratic_return: number | null;
  identity_residual: number | null;
  weight_sum: number | null;
  n_holdings_active: number | null;
  effective_n: number | null;
  top10_weight_sum: number | null;
}

export interface SurfacePortfolioSeries {
  portfolio_id: string;
  source_kind: string;             // fund | etf | benchmark | filer_13f
  weight_basis: string | null;     // latest_holdings_constant | time_varying
  teo_frequency: string;           // "monthly"
  /** Diversification-credited variance shares (full-window), from the zarr attrs; null if absent. */
  variance_shares: {
    market: number | null;
    sector: number | null;
    subsector: number | null;
    residual: number | null;
  } | null;
  n_rows: number;
  rows: SurfacePortfolioRow[];
}

/**
 * Read the per-ETF / per-benchmark portfolio return-decomposition time series.
 * `portfolioId` = a BW-* surface id (BW-ETF-…, BW-BENCH-…, also BW-FUND-…/BW-FILER-…
 * fall through to their own ds_portfolio.zarr). Returns null when there's no zarr,
 * no teos, or nothing in the requested date window.
 */
export async function readSurfacePortfolioSeries(
  portfolioId: string,
  options: FundPortfolioOptions = {},
): Promise<SurfacePortfolioSeries | null> {
  const ck = generateCacheKey("funds_zarr", "surface_portfolio", {
    portfolio: portfolioId.toUpperCase(),
    start: options.startDate ?? "",
    end: options.endDate ?? "",
  });
  return withZarrCache(
    ck,
    () => computeSurfacePortfolioSeries(portfolioId, options),
    { emptyValue: null },
  );
}

async function computeSurfacePortfolioSeries(
  portfolioId: string,
  options: FundPortfolioOptions,
): Promise<SurfacePortfolioSeries | null> {
  const grp = await openSurfaceGroup(portfolioId, "ds_portfolio.zarr");
  if (!grp) return null;
  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;

  let t0 = 0;
  let t1 = teos.length;
  if (options.startDate) while (t0 < t1 && teos[t0]! < options.startDate) t0++;
  if (options.endDate) while (t1 > t0 && teos[t1 - 1]! > options.endDate) t1--;
  if (t0 >= t1) return null;

  const series = await Promise.all(
    PORTFOLIO_VARS.map(async (varName) => ({
      name: varName,
      data: await readFloatSlice1d(grp, varName, t0, t1),
    })),
  );
  const rows: SurfacePortfolioRow[] = [];
  for (let i = 0; i < t1 - t0; i++) {
    const row: Record<string, unknown> = { teo: teos[t0 + i]! };
    for (const s of series) row[s.name] = s.data?.[i] ?? null;
    rows.push(row as unknown as SurfacePortfolioRow);
  }

  const attrs = (grp.attrs ?? {}) as Record<string, unknown>;
  const numAttr = (k: string): number | null => {
    const v = attrs[k];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const varianceShares =
    attrs.adjusted_l1_market_er != null || attrs.adjusted_l3_residual_er != null
      ? {
          market: numAttr("adjusted_l1_market_er"),
          sector: numAttr("adjusted_l2_sector_er"),
          subsector: numAttr("adjusted_l3_subsector_er"),
          residual: numAttr("adjusted_l3_residual_er"),
        }
      : null;

  return {
    portfolio_id: portfolioId.toUpperCase(),
    source_kind: typeof attrs.source_kind === "string" ? attrs.source_kind : _portfolioSourceKind(portfolioId),
    weight_basis: typeof attrs.weight_basis === "string" ? attrs.weight_basis : null,
    teo_frequency: typeof attrs.teo_frequency === "string" ? attrs.teo_frequency : "monthly",
    variance_shares: varianceShares,
    n_rows: rows.length,
    rows,
  };
}


// ===========================================================================
// BENCH-ACTIVE SIGNALS — custom + style-cell benchmarks (bench_active_signals.md)
//
// Read-time extension of the BenchmarkFit route to the full bench registry:
//   - static          — existing bw_bench_id surfaces (computeBenchmarkFit above)
//   - ff_own          — endogenous custom benchmark: free-float-cap weight of
//                       the SUBJECT's own holdings (w_b(s) = cap(s)/Σcaps(held)).
//                       Caps come from the ERM3 stocks-side `ds_market_cap.zarr`
//                       (eodhd tree, ZARR_GCS_PREFIX) at the latest teo ≤ the
//                       subject's teo; `free_float_market_cap` preferred,
//                       `market_cap` fallback. Missing/invalid caps are DROPPED
//                       and counted (cap_coverage) — never synthesized.
//   - cell_<slug>     — 9-box style-cell benchmark: the MV weighting vector
//                       from equity_style_9box/{Cell}/ds_symbols.zarr at the
//                       latest teo ≤ the subject's teo.
//   - all             — fan-out: SPY + ff_own + the subject's declared style
//                       cell (funds: public.funds.equity_style_9box; 13F
//                       filers: filer_portfolios_latest.dominant_9box) when resolvable.
// All three custom kinds share the one canonical fit kernel (fitWeightVectors)
// with the static path.
// ===========================================================================

export type BenchRef =
  | { kind: "static"; bwBenchId: string }
  | { kind: "ff_own" }
  | { kind: "cell"; slug: string; cellName: StyleCellName; pathComponent: string }
  | { kind: "all" };

export const FF_OWN_BENCH_ID = "ff_own";

/**
 * Parse a `benchmark` param into a typed BenchRef. Accepts the static
 * aliases/bw_bench_ids (`SPY`, `70/30`, `BW-BENCH-…`), `ff_own`,
 * `cell_<9box-slug>` (e.g. `cell_large-growth`), and `all`. Returns null for
 * anything unresolvable (unknown alias, bad cell slug).
 */
export function parseBenchRef(input: string): BenchRef | null {
  const s = (input ?? "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === FF_OWN_BENCH_ID) return { kind: "ff_own" };
  if (low === "all") return { kind: "all" };
  if (low.startsWith("cell_")) {
    const slug = low.slice("cell_".length);
    const cellName = styleSlugToName(slug);
    const pathComponent = styleSlugToPathComponent(slug);
    if (!cellName || !pathComponent) return null;
    return { kind: "cell", slug, cellName, pathComponent };
  }
  const bwBenchId = resolveBenchmarkId(s);
  return bwBenchId ? { kind: "static", bwBenchId } : null;
}

/** True when the `benchmark` param selects a custom (billed) bench kind. */
export function isCustomBenchInput(input: string): boolean {
  const low = (input ?? "").trim().toLowerCase();
  return low === FF_OWN_BENCH_ID || low === "all" || low.startsWith("cell_");
}

export interface FfOwnBenchWeights {
  /** symbol → cap weight, renormalized over the capped names only (Σ = 1). */
  weights: Map<string, number>;
  /** Share of the subject's weight backed by a valid cap. */
  cap_coverage: number;
  /** Held symbols dropped for a missing/invalid cap. */
  n_cap_dropped: number;
}

/**
 * Build the ff_own benchmark: cap-weight the subject's own holdings,
 * `w_b(s) = cap(s) / Σ caps(held)`. Held symbols with a missing/invalid cap
 * are dropped, the bench renormalized over the survivors, and the drop is
 * counted (`cap_coverage` = share of subject weight retained). Pure; returns
 * null when no held symbol has a valid cap. NEVER synthesizes caps
 * (no-mock-data).
 */
export function buildFfOwnBenchWeights(
  subjectWeights: ReadonlyMap<string, number>,
  caps: ReadonlyMap<string, number | null>,
): FfOwnBenchWeights | null {
  let totalW = 0;
  for (const w of subjectWeights.values()) if (w > 0) totalW += w;
  if (totalW <= 0) return null;

  let coveredW = 0;
  let nDropped = 0;
  let capSum = 0;
  const validCaps = new Map<string, number>();
  for (const [s, w] of subjectWeights) {
    if (!(w > 0)) continue;
    const c = caps.get(s);
    if (c != null && Number.isFinite(c) && c > 0) {
      validCaps.set(s, c);
      capSum += c;
      coveredW += w;
    } else {
      nDropped++;
    }
  }
  if (validCaps.size === 0 || capSum <= 0) return null;

  const weights = new Map<string, number>();
  for (const [s, c] of validCaps) weights.set(s, c / capSum);
  return {
    weights,
    cap_coverage: coveredW / totalW,
    n_cap_dropped: nDropped,
  };
}

export interface MarketCapRow {
  /** Which cap variable was served: free_float preferred, total fallback. */
  cap_var: "free_float_market_cap" | "market_cap";
  /** teo of the cap cross-section (latest ≤ the requested as-of). */
  caps_as_of: string;
  /** Requested symbol → cap; null = not in the store's roster. */
  caps: Map<string, number | null>;
}

/** Stocks-side (eodhd) tree — same bucket, ZARR_GCS_PREFIX basePath (through CURRENT when release slots are on). */
async function openStocksSideZarrGroup(
  basename: string,
): Promise<Group<Readable> | null> {
  return openZarrGroupAtPrefix(basename, await resolveZarrGcsPrefix());
}

/** True when a group contains an array with this name. */
async function hasZarrArray(grp: Group<Readable>, varName: string): Promise<boolean> {
  try {
    await open.v2(grp.resolve(varName), { kind: "array" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read one market-cap cross-section (latest teo ≤ `asOfTeo`) from the ERM3
 * stocks-side `ds_market_cap.zarr` for the requested bw_sym_ids.
 *
 * The store is (teo, symbol) float32, chunked {teo: -1, symbol: 1000} — a
 * full-row read would pull every chunk, so the read is grouped by symbol
 * chunk-block and only blocks overlapping the requested roster are fetched.
 * `free_float_market_cap` is preferred; when the array is absent the reader
 * falls back to `market_cap` (same store) and reports which var it served.
 * Returns null when the store / coords are missing or no teo ≤ asOfTeo.
 */
export async function readMarketCapRow(
  symbols: string[],
  opts: { asOfTeo?: string } = {},
): Promise<MarketCapRow | null> {
  const grp = await openStocksSideZarrGroup("ds_market_cap.zarr");
  if (!grp) return null;
  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const storeSymbols = await readSymbolStrings(grp);
  if (!storeSymbols || storeSymbols.length === 0) return null;

  let teoIdx = teos.length - 1;
  if (opts.asOfTeo) {
    teoIdx = -1;
    for (let i = teos.length - 1; i >= 0; i--) {
      if ((teos[i] ?? "") <= opts.asOfTeo) { teoIdx = i; break; }
    }
    if (teoIdx < 0) return null;
  }

  const capVar = (await hasZarrArray(grp, "free_float_market_cap"))
    ? ("free_float_market_cap" as const)
    : (await hasZarrArray(grp, "market_cap"))
      ? ("market_cap" as const)
      : null;
  if (!capVar) return null;

  const symIndex = new Map<string, number>();
  for (let i = 0; i < storeSymbols.length; i++) symIndex.set(storeSymbols[i]!, i);

  // Resolve requested symbols to store indices; symbols off the roster come
  // back as null caps (dropped + counted by the caller, never fabricated).
  const caps = new Map<string, number | null>();
  const wanted = new Map<number, string[]>(); // store idx → requested symbols
  for (const raw of symbols) {
    const s = raw.trim();
    if (!s || caps.has(s)) continue;
    const idx = symIndex.get(s);
    if (idx === undefined) {
      caps.set(s, null);
      continue;
    }
    caps.set(s, null);
    const list = wanted.get(idx);
    if (list) list.push(s);
    else wanted.set(idx, [s]);
  }
  if (wanted.size === 0) {
    return { cap_var: capVar, caps_as_of: teos[teoIdx]!, caps };
  }

  let arr;
  try {
    arr = await open.v2(grp.resolve(capVar), { kind: "array" });
  } catch {
    return null;
  }
  // Dimension-order guard: production is (teo, symbol), but resolve from the
  // shape rather than assuming so a transposed store fails safe (null).
  const shape = arr.shape ?? [];
  const teoFirst =
    shape.length === 2 && shape[0] === teos.length && shape[1] === storeSymbols.length;
  const symFirst =
    shape.length === 2 && shape[0] === storeSymbols.length && shape[1] === teos.length;
  if (!teoFirst && !symFirst) return null;
  const symChunk = arr.chunks?.[teoFirst ? 1 : 0] || 1000;

  // Group wanted indices by symbol chunk-block; one slice read per touched
  // block (each read = one zarr chunk).
  const byBlock = new Map<number, number[]>();
  for (const idx of wanted.keys()) {
    const b0 = Math.floor(idx / symChunk) * symChunk;
    const list = byBlock.get(b0);
    if (list) list.push(idx);
    else byBlock.set(b0, [idx]);
  }
  for (const [b0, indices] of byBlock) {
    const b1 = Math.min(b0 + symChunk, storeSymbols.length);
    let block: (number | null)[] | null = null;
    try {
      const ch = await get(
        arr,
        teoFirst ? [teoIdx, slice(b0, b1)] : [slice(b0, b1), teoIdx],
      );
      const d = ch?.data;
      if (d instanceof Float32Array || d instanceof Float64Array) {
        block = Array.from(d, (x) => (Number.isFinite(x) ? x : null));
      }
    } catch {
      block = null;
    }
    if (!block) continue; // leave these symbols as null caps (dropped + counted)
    for (const idx of indices) {
      const v = block[idx - b0] ?? null;
      for (const s of wanted.get(idx)!) caps.set(s, v);
    }
  }

  return { cap_var: capVar, caps_as_of: teos[teoIdx]!, caps };
}

export interface StyleCellWeightVector {
  cell_slug: string;
  teo: string;
  weighting: "mv";
  /** symbol → MV weight, renormalized to Σ = 1 over positive entries. */
  weights: Map<string, number>;
}

/**
 * The style-cell benchmark vector: the MV weighting from
 * `equity_style_9box/{Cell}/ds_symbols.zarr` at the latest teo ≤ `asOfTeo`.
 * Returns null when the cell surface / the `mv` weighting / a usable teo is
 * missing.
 */
export async function readStyleCellWeightVector(
  slug: string,
  opts: { asOfTeo?: string } = {},
): Promise<StyleCellWeightVector | null> {
  const pathComponent = styleSlugToPathComponent(slug);
  if (!pathComponent) return null;
  const grp = await openCohortZarrGroup(
    "equity_style_9box",
    pathComponent,
    "ds_symbols.zarr",
  );
  if (!grp) return null;
  const teos = await readTeoStrings(grp);
  if (!teos || teos.length === 0) return null;
  const symbols = await readSymbolStrings(grp);
  if (!symbols || symbols.length === 0) return null;
  const weightings = await readWeightingCoord(grp);
  if (!weightings || weightings.length === 0) return null;
  const wIdx = weightings.findIndex((w) => w.toLowerCase() === "mv");
  if (wIdx < 0) return null;

  let teoIdx = teos.length - 1;
  if (opts.asOfTeo) {
    teoIdx = -1;
    for (let i = teos.length - 1; i >= 0; i--) {
      if ((teos[i] ?? "") <= opts.asOfTeo) { teoIdx = i; break; }
    }
    if (teoIdx < 0) return null;
  }

  const vec = await readFloat3dSlice(grp, "weight", teoIdx, symbols.length, wIdx);
  if (!vec) return null;
  let total = 0;
  for (const v of vec) if (v != null && v > 0) total += v;
  if (total <= 0) return null;
  const weights = new Map<string, number>();
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (v != null && v > 0) weights.set(symbols[i]!, v / total);
  }
  if (weights.size === 0) return null;
  return { cell_slug: slug, teo: teos[teoIdx]!, weighting: "mv", weights };
}

/**
 * The subject's declared style cell for the `all` fan-out: funds →
 * public.funds.equity_style_9box; 13F filers/synths →
 * filer_portfolios_latest.dominant_9box. ETF/benchmark subjects have no declared cell —
 * null (the fan-out then serves SPY + ff_own only). Best-effort: any lookup
 * failure is null, never an error.
 */
export async function resolveSubjectStyleCell(
  portfolioId: string,
): Promise<{ cellName: StyleCellName; slug: string } | null> {
  const id = portfolioId.toUpperCase();
  try {
    const admin = createAdminClient();
    let raw: string | null = null;
    if (id.startsWith("BW-FUND-")) {
      const { data, error } = await admin
        .from("funds")
        .select("equity_style_9box")
        .eq("bw_fund_id", id)
        .maybeSingle();
      if (error) return null;
      raw = (data as { equity_style_9box?: string | null } | null)?.equity_style_9box ?? null;
    } else if (id.startsWith("BW-FILER-") || id.startsWith("BW-SYNTH-")) {
      const { data, error } = await admin
        .from("filer_portfolios_latest")
        .select("dominant_9box")
        .eq("bw_filer_id", id)
        .maybeSingle();
      if (error) {
        console.warn(`[resolveSubjectStyleCell] filer_portfolios_latest lookup failed for ${id}: ${error.message}`);
        return null;
      }
      raw = (data as { dominant_9box?: string | null } | null)?.dominant_9box ?? null;
    } else {
      return null;
    }
    if (!raw) return null;
    const slug = styleNameToSlug(raw.trim());
    const cellName = slug ? styleSlugToName(slug) : null;
    return slug && cellName ? { cellName, slug } : null;
  } catch {
    return null;
  }
}

/**
 * Fit a subject against one custom bench (`ff_own` or `cell_<slug>`).
 * Static benches are served by `computeBenchmarkFit`; this returns null for
 * them (and for `all` — use `computeBenchActiveFitAll`). 404 semantics: null
 * when the subject surface, the cap store, or the cell surface is missing,
 * or when no held symbol has a valid cap.
 */
export async function computeBenchActiveFit(
  subjectId: string,
  benchmarkInput: string,
  opts: { asOf?: string; topN?: number } = {},
): Promise<BenchmarkFitResult | null> {
  const ref = parseBenchRef(benchmarkInput);
  if (!ref || ref.kind === "static" || ref.kind === "all") return null;
  const resolvedSubject = resolveSubjectId(subjectId);
  const topN = Math.min(Math.max(opts.topN ?? 10, 1), 100);

  const ck = generateCacheKey("funds_zarr", "benchmark_fit_custom", {
    subject: resolvedSubject,
    bench: ref.kind === "ff_own" ? FF_OWN_BENCH_ID : `cell_${ref.slug}`,
    asOf: opts.asOf ?? "",
    topN,
    v: BENCH_ACTIVE_SCHEMA_VERSION,
  });
  const fit = await withZarrCache(
    ck,
    () => computeBenchActiveFitUncached(resolvedSubject, ref, topN, opts),
    { emptyValue: null, ttl: FUNDS_ZARR_DAILY_SURFACE_TTL },
  );
  return fit && servableFit(fit);
}

async function computeBenchActiveFitUncached(
  resolvedSubject: string,
  ref: Extract<BenchRef, { kind: "ff_own" | "cell" }>,
  topN: number,
  opts: { asOf?: string },
): Promise<BenchmarkFitResult | null> {
  const subj = await readSurfaceWeightVector(resolvedSubject, { asOfTeo: opts.asOf });
  if (!subj) return null;

  if (ref.kind === "ff_own") {
    const capRow = await readMarketCapRow([...subj.weights.keys()], { asOfTeo: subj.teo });
    if (!capRow) return null;
    const bench = buildFfOwnBenchWeights(subj.weights, capRow.caps);
    if (!bench) return null;
    const stats = fitWeightVectors(subj.weights, bench.weights, topN);
    return {
      fit_schema_version: BENCH_ACTIVE_SCHEMA_VERSION,
      subject_id: resolvedSubject,
      subject_source_kind: subj.source_kind,
      benchmark_context_id: FF_OWN_BENCH_ID,
      benchmark_name: "Own-holdings free-float cap benchmark",
      benchmark_kind: "ff_own",
      subject_teo: subj.teo,
      benchmark_teo: capRow.caps_as_of,
      ...stats,
      benchmark_provenance: {
        cap_var: capRow.cap_var,
        cap_coverage: bench.cap_coverage,
        caps_as_of: capRow.caps_as_of,
        n_cap_dropped: bench.n_cap_dropped,
      },
    };
  }

  // ref.kind === "cell": the cell surface at its latest teo ≤ the subject's teo.
  const cell = await readStyleCellWeightVector(ref.slug, { asOfTeo: subj.teo });
  if (!cell) return null;
  const stats = fitWeightVectors(subj.weights, cell.weights, topN);
  return {
    fit_schema_version: BENCH_ACTIVE_SCHEMA_VERSION,
    subject_id: resolvedSubject,
    subject_source_kind: subj.source_kind,
    benchmark_context_id: `cell_${ref.slug}`,
    benchmark_name: `9-box style cell: ${ref.cellName} (MV)`,
    benchmark_kind: "cell",
    subject_teo: subj.teo,
    benchmark_teo: cell.teo,
    ...stats,
    benchmark_provenance: { cell_slug: ref.slug, cell_teo: cell.teo },
  };
}

export interface BenchActiveAllResult {
  fit_schema_version: string;
  subject_id: string;
  subject_source_kind: string;
  subject_teo: string;
  fits: BenchmarkFitResult[];
  /** Benches skipped because their inputs were unavailable (never fabricated). */
  omitted: { benchmark: string; reason: string }[];
}

/**
 * `benchmark=all` fan-out: SPY (static surface) + ff_own + the subject's
 * declared style cell when resolvable. One response (one capability call);
 * benches whose inputs are missing are listed in `omitted`, never fabricated.
 * Returns null when no fit could be computed at all.
 */
export interface BenchFanOutItem {
  /** Label used in fits/omitted (SPY, ff_own, cell_<slug>). */
  label: string;
  /** Registry key for the readiness gate. */
  benchId: string;
  /** computeBenchmarkFit / computeBenchActiveFit input. */
  input: string;
  kind: "static" | "custom";
}

/**
 * The `all` fan-out plan against the readiness registry: benches marked
 * `development` are omitted with reason `under_development` (never
 * computed); a subject with no declared style cell omits `cell_*`.
 * Pure — the compute loop below just executes it.
 */
export function planBenchActiveFanOut(cellSlug: string | null): {
  live: BenchFanOutItem[];
  omitted: { benchmark: string; reason: string }[];
} {
  const items: BenchFanOutItem[] = [
    { label: "SPY", benchId: "BW-BENCH-SPY", input: "SPY", kind: "static" },
    { label: FF_OWN_BENCH_ID, benchId: FF_OWN_BENCH_ID, input: FF_OWN_BENCH_ID, kind: "custom" },
  ];
  if (cellSlug) {
    items.push({
      label: `cell_${cellSlug}`,
      benchId: `cell_${cellSlug}`,
      input: `cell_${cellSlug}`,
      kind: "custom",
    });
  }
  const live = items.filter((i) => isBenchLive(i.benchId));
  const omitted = items
    .filter((i) => !isBenchLive(i.benchId))
    .map((i) => ({ benchmark: i.label, reason: "under_development" }));
  if (!cellSlug) {
    omitted.push({ benchmark: "cell_*", reason: "no declared style cell for this subject" });
  }
  return { live, omitted };
}

export async function computeBenchActiveFitAll(
  subjectId: string,
  opts: { asOf?: string; topN?: number } = {},
): Promise<BenchActiveAllResult | null> {
  const resolvedSubject = resolveSubjectId(subjectId);
  const fits: BenchmarkFitResult[] = [];

  // Readiness gate: development benches are omitted, never computed.
  const cell = await resolveSubjectStyleCell(resolvedSubject);
  const plan = planBenchActiveFanOut(cell?.slug ?? null);
  const omitted = [...plan.omitted];

  for (const item of plan.live) {
    let fit: BenchmarkFitResult | null;
    try {
      fit =
        item.kind === "static"
          ? await computeBenchmarkFit(resolvedSubject, item.input, opts)
          : await computeBenchActiveFit(resolvedSubject, item.input, opts);
    } catch (err) {
      if (!(err instanceof FundDataWithheldError) || err.scope !== "style") throw err;
      omitted.push({ benchmark: item.label, reason: err.code });
      continue;
    }
    if (fit) {
      fits.push(fit);
    } else {
      omitted.push({
        benchmark: item.label,
        reason:
          item.kind === "static"
            ? "subject or SPY surface unavailable"
            : item.benchId === FF_OWN_BENCH_ID
              ? "subject surface or cap data unavailable"
              : "cell surface unavailable",
      });
    }
  }

  if (fits.length === 0) return null;
  return {
    fit_schema_version: BENCH_ACTIVE_SCHEMA_VERSION,
    subject_id: resolvedSubject,
    subject_source_kind: fits[0]!.subject_source_kind,
    subject_teo: fits[0]!.subject_teo,
    fits,
    omitted,
  };
}
