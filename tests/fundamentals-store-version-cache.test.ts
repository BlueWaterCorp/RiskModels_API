/**
 * Fundamentals Redis keys carry the store's `store_version` (ERM3-97).
 *
 * ERM3 #526 stamps every ds_fundamentals build with a fresh `store_version`
 * root attr and republishes to the same object path. Before this change the
 * row-identity and row-pack keys did not carry it, so a pack (or a symbol
 * index) from the previous build kept being served until the purge ran, and
 * a cached symbol index from one build could be applied to the next build's
 * rows. Now both keys carry the version of the group the values were read
 * from, and each pack is read from that one opened group.
 *
 * GCS is an in-memory object map behind a mocked @google-cloud/storage; Redis
 * is an in-memory map behind the real key builder. The stores are tiny
 * consolidated zarr v2 groups. Values are real: Apple's quarter to
 * 2024-09-28 (10-K filed 2024-11-01, revenue $94.930bn) and Microsoft's
 * quarter to 2024-09-30 (10-Q filed 2024-10-30, revenue $65.585bn), NVIDIA's
 * quarter to 2024-10-27 (10-Q filed 2024-11-20, revenue $35.082bn).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const objects = vi.hoisted(() => new Map<string, Uint8Array | string>());
const downloads = vi.hoisted(() => [] as string[]);
const redis = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@google-cloud/storage", () => {
  class File {
    constructor(private readonly name: string) {}
    async download(): Promise<[Buffer]> {
      downloads.push(this.name);
      const v = objects.get(this.name);
      if (v === undefined) {
        const e = new Error("No such object") as Error & { code?: number };
        e.code = 404;
        throw e;
      }
      return [typeof v === "string" ? Buffer.from(v, "utf8") : Buffer.from(v)];
    }
  }
  class Bucket {
    file(name: string) {
      return new File(name);
    }
  }
  class Storage {
    bucket() {
      return new Bucket();
    }
  }
  return { Storage };
});

vi.mock("@/lib/cache/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cache/redis")>();
  return {
    ...actual,
    getCache: async (key: string) => (redis.has(key) ? redis.get(key) : null),
    setCache: async (key: string, value: unknown) => {
      redis.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
});

import {
  _readRowPackCachedForTest,
  fundamentalsStoreHas,
  resetFundamentalsStoreCache,
} from "@/lib/dal/fundamentals-zarr-reader";
import { resetZarrReleaseSlotCache } from "@/lib/dal/zarr-release-slots";
import { zarrFundamentalsBasename } from "@/lib/zarr-config";

const ENV_KEYS = ["ZARR_GCS_PREFIX", "ZARR_GCS_RELEASE_SLOTS", "ZARR_GCS_CURRENT_TTL_MS"] as const;
const saved = new Map<string, string | undefined>();
for (const k of ENV_KEYS) saved.set(k, process.env[k]);

const DAY_UNITS = "days since 1970-01-01";
const day = (iso: string) => BigInt(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

interface Company {
  symbol: string;
  ticker: string;
  periodEnd: string;
  filed: string;
  revenue: number;
}
const AAPL: Company = { symbol: "BW-T-AAPL", ticker: "AAPL", periodEnd: "2024-09-28", filed: "2024-11-01", revenue: 94_930_000_000 };
const MSFT: Company = { symbol: "BW-T-MSFT", ticker: "MSFT", periodEnd: "2024-09-30", filed: "2024-10-30", revenue: 65_585_000_000 };
const NVDA: Company = { symbol: "BW-T-NVDA", ticker: "NVDA", periodEnd: "2024-10-27", filed: "2024-11-20", revenue: 35_082_000_000 };

function utf32(values: string[], width: number): Uint8Array {
  const out = new Uint8Array(values.length * width * 4);
  const view = new DataView(out.buffer);
  values.forEach((s, i) => {
    [...s].forEach((ch, j) => view.setUint32((i * width + j) * 4, ch.codePointAt(0)!, true));
  });
  return out;
}

function zarray(shape: number[], dtype: string, fill: unknown) {
  return { zarr_format: 2, shape, chunks: shape, dtype, compressor: null, fill_value: fill, order: "C", filters: null };
}

/**
 * Publish a fundamentals store whose symbol axis holds `companies` in that order.
 * One period column: each company's own quarter end (the two quarter ends differ by
 * two days, so the axis has two columns and each company files in its own).
 */
function publish(companies: Company[], storeVersion?: string): void {
  const prefix = `eodhd/${zarrFundamentalsBasename()}`;
  const peds = [...new Set(companies.map((c) => c.periodEnd))].sort();
  const n = companies.length;
  const p = peds.length;
  const filed = new BigInt64Array(n * p).fill(-9223372036854775808n);
  const revenue = new Float64Array(n * p).fill(Number.NaN);
  companies.forEach((c, i) => {
    const j = peds.indexOf(c.periodEnd);
    filed[i * p + j] = day(c.filed);
    revenue[i * p + j] = c.revenue;
  });
  const attrs: Record<string, unknown> = { layer: "ds_fundamentals (test)" };
  if (storeVersion !== undefined) attrs.store_version = storeVersion;
  const metadata: Record<string, unknown> = {
    ".zgroup": { zarr_format: 2 },
    ".zattrs": attrs,
    "symbol/.zarray": zarray([n], "<U12", ""),
    "symbol/.zattrs": {},
    "ticker/.zarray": zarray([n], "<U12", ""),
    "ticker/.zattrs": {},
    "unique_ticker/.zarray": zarray([n], "<U12", ""),
    "unique_ticker/.zattrs": {},
    "period_end_date/.zarray": zarray([p], "<i8", null),
    "period_end_date/.zattrs": { units: DAY_UNITS },
    "filed_date/.zarray": zarray([n, p], "<i8", null),
    "filed_date/.zattrs": { units: DAY_UNITS },
    "revenue/.zarray": zarray([n, p], "<f8", "NaN"),
    "revenue/.zattrs": {},
  };
  objects.set(`${prefix}/symbol/0`, utf32(companies.map((c) => c.symbol), 12));
  objects.set(`${prefix}/ticker/0`, utf32(companies.map((c) => c.ticker), 12));
  objects.set(`${prefix}/unique_ticker/0`, utf32(companies.map((c) => c.ticker), 12));
  objects.set(`${prefix}/period_end_date/0`, new Uint8Array(new BigInt64Array(peds.map(day)).buffer));
  objects.set(`${prefix}/filed_date/0.0`, new Uint8Array(filed.buffer));
  objects.set(`${prefix}/revenue/0.0`, new Uint8Array(revenue.buffer));
  objects.set(`${prefix}/.zmetadata`, JSON.stringify({ zarr_consolidated_format: 1, metadata }));
}

function revenueOf(pack: Awaited<ReturnType<typeof _readRowPackCachedForTest>>): number[] {
  return (pack?.vars.revenue ?? []).filter((v): v is number => v !== null);
}

beforeEach(() => {
  objects.clear();
  downloads.length = 0;
  redis.clear();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.ZARR_GCS_PREFIX = "rm_api_data/eodhd";
  resetZarrReleaseSlotCache();
  resetFundamentalsStoreCache();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetZarrReleaseSlotCache();
  resetFundamentalsStoreCache();
});

describe("fundamentals cache keys carry store_version (ERM3-97)", () => {
  it("both Redis keys name the store_version the values were read from", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    const pack = await _readRowPackCachedForTest("AAPL");
    expect(revenueOf(pack)).toEqual([AAPL.revenue]);
    const keys = [...redis.keys()];
    expect(keys).toContain("riskmodels:fundamentals_zarr:row_identity_v2:store_version=v1aaaa:ticker=AAPL");
    expect(keys).toContain("riskmodels:fundamentals_zarr:row_pack_v9:store_version=v1aaaa:symbol=BW-T-AAPL");
    expect(keys.every((k) => k.includes("store_version=v1aaaa"))).toBe(true);
  });

  it("a republish to the same path is served at once after the store reopens, with no purge", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    expect(revenueOf(await _readRowPackCachedForTest("AAPL"))).toEqual([AAPL.revenue]);

    // Next build: the symbol axis order changes (MSFT first) and Redis is NOT purged.
    // Before ERM3-97 the cached identity (index 0 = AAPL) was applied to the new axis,
    // where index 0 is MSFT, and the cached v1 pack kept being served.
    publish([MSFT, AAPL], "v2bbbb");
    resetFundamentalsStoreCache(); // the in-process open expires (ZARR_GCS_CURRENT_TTL_MS)
    const pack = await _readRowPackCachedForTest("AAPL");
    expect(pack?.ticker).toBe("AAPL");
    expect(revenueOf(pack)).toEqual([AAPL.revenue]);
    expect(pack?.filedDates.filter(Boolean)).toEqual([AAPL.filed]);
    expect([...redis.keys()].some((k) => k.includes("store_version=v2bbbb:symbol=BW-T-AAPL"))).toBe(true);
  });

  it("a stale pack under the old version is never read once the new version is open", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    await _readRowPackCachedForTest("AAPL");
    // Poison the old-version pack: if the reader ever used the v1 key again it would serve this.
    const oldKeys = [...redis.keys()].filter((k) => k.includes(":row_pack_") && k.includes("BW-T-AAPL"));
    expect(oldKeys).toHaveLength(1);
    redis.set(oldKeys[0]!, { ...(redis.get(oldKeys[0]!) as object), ticker: "STALE" });
    publish([AAPL, MSFT], "v2bbbb");
    resetFundamentalsStoreCache();
    expect((await _readRowPackCachedForTest("AAPL"))?.ticker).toBe("AAPL");
  });

  it("a warm cache hit reads nothing from GCS", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    await _readRowPackCachedForTest("AAPL");
    await _readRowPackCachedForTest("MSFT");
    downloads.length = 0;
    expect(revenueOf(await _readRowPackCachedForTest("AAPL"))).toEqual([AAPL.revenue]);
    expect(downloads).toEqual([]);
  });

  it("concurrent cold reads share one open of the store", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    await Promise.all([_readRowPackCachedForTest("AAPL"), _readRowPackCachedForTest("MSFT")]);
    // .zmetadata: one open plus the uncached version checks (identity and pack, per ticker).
    expect(downloads.filter((d) => d.endsWith("/.zmetadata"))).toHaveLength(1 + 2 * 2);
  });

  it("a republish inside the memo window caches nothing under the old version", async () => {
    // Review finding: the memoized v1 group reads chunks lazily from the fixed path, so a
    // miss after a republish would read v2 rows at v1's symbol index and cache them as v1.
    publish([AAPL, MSFT], "v1aaaa");
    await _readRowPackCachedForTest("AAPL"); // v1 identity AAPL -> index 0 cached
    for (const k of [...redis.keys()]) if (k.includes(":row_pack_")) redis.delete(k); // pack evicted
    publish([MSFT, AAPL], "v2bbbb"); // no reset: this instance still holds the v1 group
    const pack = await _readRowPackCachedForTest("AAPL");
    expect(pack?.ticker).toBe("AAPL");
    expect(revenueOf(pack)).toEqual([AAPL.revenue]);
    const v1Packs = [...redis.keys()].filter((k) => k.includes(":row_pack_") && k.includes("v1aaaa"));
    expect(v1Packs).toEqual([]);
    expect([...redis.keys()]).toContain(
      "riskmodels:fundamentals_zarr:row_pack_v9:store_version=v2bbbb:symbol=BW-T-AAPL",
    );
  });

  it("a failed reopen keeps the last opened store for one more TTL", async () => {
    process.env.ZARR_GCS_CURRENT_TTL_MS = "0";
    publish([AAPL, MSFT], "v1aaaa");
    await _readRowPackCachedForTest("AAPL");
    const meta = `eodhd/${zarrFundamentalsBasename()}/.zmetadata`;
    const saved = objects.get(meta)!;
    objects.set(meta, "{not json"); // the reopen fails
    // Cached tickers keep being served from Redis instead of returning "not in store".
    expect(revenueOf(await _readRowPackCachedForTest("AAPL"))).toEqual([AAPL.revenue]);
    objects.set(meta, saved);
  });

  it("an open failure with no earlier store returns null and caches nothing", async () => {
    objects.set(`eodhd/${zarrFundamentalsBasename()}/.zmetadata`, "{not json");
    expect(await _readRowPackCachedForTest("AAPL")).toBeNull();
    expect([...redis.keys()]).toEqual([]);
  });

  it("the open expires with ZARR_GCS_CURRENT_TTL_MS, so a republish is picked up without a reset", async () => {
    process.env.ZARR_GCS_CURRENT_TTL_MS = "0";
    publish([AAPL, MSFT], "v1aaaa");
    await _readRowPackCachedForTest("AAPL");
    publish([MSFT, AAPL], "v2bbbb");
    const pack = await _readRowPackCachedForTest("AAPL");
    expect(revenueOf(pack)).toEqual([AAPL.revenue]);
    expect([...redis.keys()].some((k) => k.includes("store_version=v2bbbb"))).toBe(true);
  });

  it("a store without store_version (before ERM3 #526) is still served, under an explicit marker", async () => {
    publish([AAPL, MSFT]);
    const pack = await _readRowPackCachedForTest("MSFT");
    expect(revenueOf(pack)).toEqual([MSFT.revenue]);
    expect([...redis.keys()]).toContain(
      "riskmodels:fundamentals_zarr:row_pack_v9:store_version=unversioned:symbol=BW-T-MSFT",
    );
  });

  it("an unknown ticker is negative-cached under the current version only", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    expect(await _readRowPackCachedForTest("NVDA")).toBeNull();
    expect([...redis.keys()]).toEqual([
      "riskmodels:fundamentals_zarr:row_identity_v2:store_version=v1aaaa:ticker=NVDA",
    ]);
    // The next build adds the ticker: the v1 negative entry does not hide it.
    publish([AAPL, MSFT, NVDA], "v2bbbb");
    resetFundamentalsStoreCache();
    expect(revenueOf(await _readRowPackCachedForTest("NVDA"))).toEqual([NVDA.revenue]);
  });
});

describe("fundamentalsStoreHas (RMAPI-54)", () => {
  const prefix = () => `eodhd/${zarrFundamentalsBasename()}`;

  it("tells a listed ticker, a missing one and an unreadable store apart", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    expect(await fundamentalsStoreHas("AAPL")).toBe(true);
    expect(await fundamentalsStoreHas("NVDA")).toBe(false);
    objects.clear();
    resetFundamentalsStoreCache();
    expect(await fundamentalsStoreHas("NVDA")).toBeNull();
  });

  it("a listed ticker whose filings cannot be read is present, not missing", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    objects.delete(`${prefix()}/filed_date/0.0`);
    expect(await fundamentalsStoreHas("AAPL")).toBe(true);
  });

  it("an unreadable label coordinate is unknown, not missing", async () => {
    publish([AAPL, MSFT], "v1aaaa");
    objects.delete(`${prefix()}/unique_ticker/0`);
    expect(await fundamentalsStoreHas("NVDA")).toBeNull();
  });
});
