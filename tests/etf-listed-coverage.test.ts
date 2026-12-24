/**
 * ETF coverage = matched value / listed value on the last date with a sponsor file.
 * Values are from the published ds_ph stores (books of 2026-12-21).
 */
import { afterEach, describe, expect, it } from "vitest";
import { etfListedCoverage, resolveSubjectId, tickerToBwEtfId } from "@/lib/dal/funds-zarr-reader";

const EFA = { listed: 75366787745.64, matched: 21406184026.74 };
const at = (values: (number | null)[]) => async (i: number) => values[i] ?? null;

describe("etfListedCoverage", () => {
  it("uses the whole listed book, not the matched sleeve (EFA is 28%, not 98%)", async () => {
    const c = await etfListedCoverage(["2026-12-21"], [EFA.listed], at([EFA.matched]));
    expect(c.coverage_pct).toBeCloseTo(0.284, 3);
    expect(c.listed_value).toBe(EFA.listed);
    expect(c.coverage_as_of).toBe("2026-12-21");
  });

  it("works in percent units (SPY) and does not cap a ratio above 1 (a negative cash row)", async () => {
    expect((await etfListedCoverage(["2026-12-21"], [100.27241], at([99.942121]))).coverage_pct).toBeCloseTo(0.9967, 4);
    expect((await etfListedCoverage(["2026-12-21"], [99.942121], at([100.27241]))).coverage_pct).toBeGreaterThan(1.003);
  });

  it("takes both sides from the last date with a listed value when later dates are forward-filled", async () => {
    const c = await etfListedCoverage(
      ["2026-12-18", "2026-12-21", "2026-12-22"],
      [1, EFA.listed, null],
      at([1, EFA.matched, EFA.matched * 2]),
    );
    expect(c.coverage_pct).toBeCloseTo(0.284, 3);
    expect(c.coverage_as_of).toBe("2026-12-21");
  });

  it("is null, never a guess, without a listed value (ARKW), a matched value or a positive total", async () => {
    const none = { listed_value: null, coverage_pct: null, coverage_as_of: null };
    expect(await etfListedCoverage(["2026-12-21"], null, at([EFA.matched]))).toEqual(none);
    expect(await etfListedCoverage(["2026-12-21"], [null], at([EFA.matched]))).toEqual(none);
    expect((await etfListedCoverage(["2026-12-21"], [EFA.listed], at([null]))).coverage_pct).toBeNull();
    const zero = await etfListedCoverage(["2026-12-18", "2026-12-21"], [EFA.listed, 0], at([EFA.matched, 0]));
    expect(zero).toEqual({ listed_value: 0, coverage_pct: null, coverage_as_of: "2026-12-21" });
  });

  it("fails the request when the matched value cannot be read, so nothing is cached", async () => {
    const down = async () => { throw new Error("storage unavailable"); };
    await expect(etfListedCoverage(["2026-12-21"], [EFA.listed], down)).rejects.toThrow("storage unavailable");
  });
});

describe("ETF store id", () => {
  afterEach(() => { delete process.env.RM_ETF_RENAME_SPLG_SPYM; });

  it("finds a renamed fund's store by either ticker", () => {
    process.env.RM_ETF_RENAME_SPLG_SPYM = "1";
    expect(tickerToBwEtfId("spym")).toBe("BW-ETF-SPLG");
    expect(resolveSubjectId("SPYM")).toBe("BW-ETF-SPLG");
    expect(tickerToBwEtfId("SPLG")).toBe("BW-ETF-SPLG");
  });

  it("follows the convention for a ticker that is not in the catalog", () => {
    expect(tickerToBwEtfId("zzzzq")).toBe("BW-ETF-ZZZZQ");
    expect(resolveSubjectId("BW-ETF-IVV")).toBe("BW-ETF-IVV");
    expect(tickerToBwEtfId("constructor")).toBe("BW-ETF-CONSTRUCTOR");
  });
});
