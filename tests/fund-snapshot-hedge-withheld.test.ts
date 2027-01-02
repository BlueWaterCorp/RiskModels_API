import { afterEach, expect, it, vi } from "vitest";

const hedge = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/dal/funds-zarr-reader", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readFundHedgeLatest: hedge.read,
  readFundBookShape: vi.fn(async () => null),
  readFundHoldingsTopN: vi.fn(async () => null),
  readFundPortfolioSeries: vi.fn(async () => []),
  readFundPortfolioDailySeries: vi.fn(async () => []),
  readFundNavSeries: vi.fn(async () => []),
}));
vi.mock("@/lib/dal/funds-engine", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveFundById: vi.fn(async () => ({ fund: { ...fundRow, equity_style_9box: null }, latest: latestRow })),
  fetchFundCohortRanks: vi.fn(async () => []),
}));

import { setFundHistoryHoldsForTest, fundWithheldError } from "@/lib/funds/history-holds";
import { loadFundSnapshot } from "@/lib/funds/snapshot-loader";
import fundRow from "./fixtures/funds/fund.json";
import latestRow from "./fixtures/funds/funds_latest.json";

afterEach(() => setFundHistoryHoldsForTest(null));

it("leaves out only the hedge section when hedge ratios are withheld", async () => {
  setFundHistoryHoldsForTest({ funds: {}, styles: {} });
  hedge.read.mockRejectedValueOnce(fundWithheldError(fundRow.bw_fund_id));
  const r = await loadFundSnapshot(fundRow.bw_fund_id);
  expect(r).toMatchObject({ ok: true, snapshot: { hedge: null, data_quality_flags: ["hedge_withheld"] } });
});

it("still fails on any other hedge error", async () => {
  setFundHistoryHoldsForTest({ funds: {}, styles: {} });
  hedge.read.mockRejectedValueOnce(new Error("store down"));
  await expect(loadFundSnapshot(fundRow.bw_fund_id)).rejects.toThrow("store down");
});
