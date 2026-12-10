import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * RMAPI-50: Funds_DAG writes `ds_nav.zarr` `teo` as ISO strings (zarr `<U10`),
 * the one per-fund store that does (DATA_MODEL_AND_MASTER_SPEC). The reader
 * used to accept only numeric dates, so every fund's NAV series read empty and
 * the snapshot dropped `nav_history`. These fixtures were written by xarray
 * exactly as `assets_v3/fund_nav.py` writes the real store (`<U10`, blosc lz4),
 * and are read through the real zarr path via ZARR_FUNDS_LOCAL_ROOT.
 */

vi.mock("@/lib/cache/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cache/redis")>();
  return {
    ...actual,
    getCache: vi.fn(async () => null),
    setCache: vi.fn(async () => undefined),
  };
});

import { readFundNavSeries, ZarrDateDecodeError } from "@/lib/dal/funds-zarr-reader";

const ROOT = path.resolve(__dirname, "fixtures/funds/zarr");
let prevRoot: string | undefined;

beforeAll(() => {
  prevRoot = process.env.ZARR_FUNDS_LOCAL_ROOT;
  process.env.ZARR_FUNDS_LOCAL_ROOT = ROOT;
});

afterAll(() => {
  if (prevRoot === undefined) delete process.env.ZARR_FUNDS_LOCAL_ROOT;
  else process.env.ZARR_FUNDS_LOCAL_ROOT = prevRoot;
});

describe("readFundNavSeries on a string-dated ds_nav.zarr", () => {
  it("decodes every month-end and its values", async () => {
    const rows = await readFundNavSeries("BW-FUND-TEST-NAV-ISO");
    expect(rows.map((r) => r.teo)).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
    ]);
    expect(rows[0]!.nav_close).toBeCloseTo(10.0);
    expect(rows[0]!.nav_return_monthly).toBeNull();
    expect(rows[3]!.nav_return_monthly).toBeCloseTo(0.0784314);
  });

  it("applies an inclusive start/end window on the decoded dates", async () => {
    const rows = await readFundNavSeries("BW-FUND-TEST-NAV-ISO", {
      startDate: "2026-02-28",
      endDate: "2026-03-31",
    });
    expect(rows.map((r) => r.teo)).toEqual(["2026-02-28", "2026-03-31"]);
  });

  it("reads as empty when the fund has no NAV store", async () => {
    await expect(readFundNavSeries("BW-FUND-TEST-NO-STORE")).resolves.toEqual([]);
  });

  it("raises ZarrDateDecodeError when a date does not parse", async () => {
    await expect(readFundNavSeries("BW-FUND-TEST-NAV-BAD")).rejects.toBeInstanceOf(
      ZarrDateDecodeError,
    );
  });
});
