import { afterEach, expect, it, vi } from "vitest";

const CUBE = {
  teo: ["2026-06-29", "2026-06-30", "2026-07-01"],
  gross_return: [0.01, 0.02, 0.03],
  l1_market: [0.01, 0.01, 0.01],
  l2_sector: [0, 0, 0],
  l3_subsector: [0, 0, 0],
  l3_residual: [0, 0.01, 0.02],
  style_return: null,
  weight_coverage: null,
};
vi.mock("@/lib/cache/redis", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getCache: vi.fn(async () => CUBE),
}));

import { readDailyReturnsCube } from "@/lib/dal/funds-zarr-reader";
import { setFundHistoryHoldsForTest } from "@/lib/funds/history-holds";

afterEach(() => setFundHistoryHoldsForTest(null));

it("limits the filing clock for a fund with no entry of its own, and only that clock", async () => {
  setFundHistoryHoldsForTest({ funds: {}, styles: {}, filingClock: { lastServed: "2026-06-30" } });
  expect(await readDailyReturnsCube("fund", "BW-FUND-X", "available_at")).toMatchObject({
    gross_return: [0.01, 0.02, null],
    withheld: [false, false, true],
  });
  expect(await readDailyReturnsCube("fund", "BW-FUND-X")).toBe(CUBE);
  expect(await readDailyReturnsCube("filer", "BW-FILER-X", "available_at")).toBe(CUBE);
});
