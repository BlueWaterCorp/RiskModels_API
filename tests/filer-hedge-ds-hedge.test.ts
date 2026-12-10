/**
 * RMAPI-17: the filer hedge sleeve reads the published `ds_hedge.zarr` (rolling regression of the filer's returns
 * on the ETFs), `diversified` view. Filers publish no `ds_hr.zarr`; before this fix every filer snapshot returned
 * `hedge_sleeve: null`.
 *
 * Expected values are the published stores of 2026-12-09 (schema 1.2, last teo 2026-10-31), read with xarray.
 * Runs only against the live bucket: RUN_LIVE_GCS=1 ZARR_FILERS_GCS_PREFIX=gs://rm_api_data/ERM3_Filers.
 */
import { describe, expect, it } from "vitest";
import { readFilerHedgeLatest } from "@/lib/dal/funds-zarr-reader";

const CHASE = "BW-FILER-CIK0000019475";
const BERKSHIRE = "BW-FILER-CIK0001067983";

const hr = (legs: { etf: string; hr: number }[], etf: string) => legs.find((l) => l.etf === etf)?.hr;

describe.skipIf(!process.env.RUN_LIVE_GCS)("filer hedge from ds_hedge.zarr", () => {
  it("Chase Investment Counsel: latest diversified regression and its fit", async () => {
    const h = await readFilerHedgeLatest(CHASE);
    expect(h).not.toBeNull();
    expect(h!.basis).toBe("returns_regression");
    expect(h!.view).toBe("diversified");
    expect(h!.teo).toBe("2026-10-31");
    expect(h!.holdings_teo).toBeNull();
    expect(h!.L1.map((l) => l.etf)).toEqual(["SPY"]);
    expect(hr(h!.L1, "SPY")).toBeCloseTo(1.05, 2);
    expect(h!.L2).toHaveLength(11);
    expect(hr(h!.L2, "XLK")).toBeCloseTo(0.22, 2);
    expect(h!.L3).toHaveLength(42);
    expect(hr(h!.L3, "SMH")).toBeCloseTo(0.069, 3);
    expect(h!.fit!.oos_r2).toBeCloseTo(0.75, 2);
    expect(h!.fit!.layer_explained_r2.L1).toBeCloseTo(0.987, 3);
    expect(h!.fit!.unhedgeable_vol).toBeCloseTo(0.0501, 4);
    expect(h!.fit!.n_obs_train).toBe(1200);
    expect(h!.fit!.window_days).toBe(1260);
    expect(h!.fit!.oos_horizon_days).toBe(60);
  }, 120_000);

  it("Berkshire Hathaway: same shape, its own ratios", async () => {
    const h = await readFilerHedgeLatest(BERKSHIRE);
    expect(h!.teo).toBe("2026-10-31");
    expect(hr(h!.L1, "SPY")).toBeCloseTo(0.871, 3);
    expect(hr(h!.L2, "XLF")).toBeCloseTo(0.343, 3);
    expect(h!.fit!.oos_r2).toBeCloseTo(0.276, 3);
    expect(h!.fit!.layer_explained_r2.L3).toBeCloseTo(0.523, 3);
  }, 120_000);
});
