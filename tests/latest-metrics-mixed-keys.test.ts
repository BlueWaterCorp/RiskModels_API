/**
 * fetchLatestMetricsWithFallback with Supabase-only and zarr-only keys in one
 * request. Before 2026-12-11 the Supabase-only key (l2_sec_beta) made the zarr
 * overlay read return empty, so the zarr-only split keys served null and
 * /api/v4/decompose never showed a split.
 *
 * Expected values are NVDA (BW-BBG000BBJQV0) as published for 2026-12-10.
 * Runs only against live stores: RUN_LIVE_GCS=1 with the production env.
 */
import { describe, expect, it } from "vitest";
import { fetchLatestMetricsWithFallback } from "@/lib/dal/risk-engine-v3";

describe.skipIf(!process.env.RUN_LIVE_GCS)("latest metrics with mixed key sources", () => {
  it("fills zarr-only keys requested beside a Supabase-only key", async () => {
    const r = await fetchLatestMetricsWithFallback(
      "BW-BBG000BBJQV0",
      ["l3_res_er", "l2_sec_beta", "style_er_l3", "stock_specific_er_l3"],
      "daily",
    );
    expect(r!.teo >= "2026-12-10").toBe(true);
    expect(r!.metrics.l2_sec_beta).not.toBeNull();
    expect(r!.metrics.style_er_l3).not.toBeNull();
    expect(r!.metrics.stock_specific_er_l3).not.toBeNull();
  }, 300_000);
});
