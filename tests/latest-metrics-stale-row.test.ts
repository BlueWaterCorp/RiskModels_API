/**
 * fetchLatestMetricsWithFallback when the `security_history_latest` row is no longer refreshed.
 * Figures are SPY's as read on 2026-12-29: the row stopped on 2026-04-08 while its Zarr series continues.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/dal/zarr-reader", () => ({
  isEtfStoreSymbol: vi.fn(async () => false),
  readHistorySlice: vi.fn(),
  readLatestRankSnapshot: vi.fn(),
  readRankingsCrossSection: vi.fn(),
  readSymbolRankSnapshot: vi.fn(),
}));
vi.mock("@/lib/dal/risk-metadata", () => ({ getRiskMetadata: vi.fn(async () => ({ data_as_of: "2026-12-28" })) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

import { fetchBatchLatestSummary, fetchLatestMetricsWithFallback, isBehindDataDate } from "@/lib/dal/risk-engine-v3";
import { isEtfStoreSymbol, readHistorySlice } from "@/lib/dal/zarr-reader";
import { createAdminClient } from "@/lib/supabase/admin";

const SPY = "BW-BBG000BDTBL9";
const slice = vi.mocked(readHistorySlice);

function storedRow(row: Record<string, unknown>) {
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { symbol: SPY, periodicity: "daily", ...row }, error: null }) };
  vi.mocked(createAdminClient).mockReturnValue({ from: () => q } as never);
}
function zarr(teo: string, metrics: Record<string, number | null>) {
  slice.mockImplementation((async (o: { endDate: string }) => ({
    rows: teo > o.endDate ? [] : Object.entries(metrics).map(([metric_key, metric_value]) => ({ symbol: SPY, teo, periodicity: "daily", metric_key, metric_value })),
    historyStarts: { [SPY]: "2000-01-03" },
  })) as never);
}

beforeEach(() => {
  slice.mockReset();
  vi.mocked(isEtfStoreSymbol).mockResolvedValue(false);
});

describe("a stored latest row that stopped", () => {
  it("gives way to the newer Zarr figures, all at one date", async () => {
    storedRow({ teo: "2026-04-08", price_close: 676.010009765625, l2_sec_beta: 0.5 });
    zarr("2026-12-28", { price_close: 738.5800170898438 });
    expect(await fetchLatestMetricsWithFallback(SPY, ["price_close", "l2_sec_beta"], "daily")).toEqual({
      teo: "2026-12-28",
      metrics: { price_close: 738.5800170898438, l2_sec_beta: null },
    });
  });

  it("stays when Zarr has no value for a figure it has (a listing that ended)", async () => {
    storedRow({ teo: "2026-04-08", price_close: 676.010009765625 });
    zarr("2026-12-28", { price_close: null });
    expect(await fetchLatestMetricsWithFallback(SPY, ["price_close"], "daily")).toEqual({
      teo: "2026-04-08",
      metrics: { price_close: 676.010009765625 },
    });
  });

  it("gives way to the session before when the newest one has no price", async () => {
    storedRow({ teo: "2026-04-08", price_close: 676.010009765625 });
    slice.mockImplementation((async (o: { endDate: string }) => ({
      rows: [["2026-12-28", null], ["2026-12-24", 740.22998046875]]
        .filter(([teo]) => (teo as string) <= o.endDate)
        .map(([teo, metric_value]) => ({ symbol: SPY, teo, periodicity: "daily", metric_key: "price_close", metric_value })),
      historyStarts: { [SPY]: "2000-01-03" },
    })) as never);
    expect(await fetchLatestMetricsWithFallback(SPY, ["price_close"], "daily")).toEqual({
      teo: "2026-12-24",
      metrics: { price_close: 740.22998046875 },
    });
  });

  it("stays when Zarr is not newer", async () => {
    storedRow({ teo: "2026-04-08", price_close: 676.010009765625 });
    zarr("2026-04-08", { price_close: 676 });
    expect((await fetchLatestMetricsWithFallback(SPY, ["price_close"], "daily"))!.metrics.price_close).toBe(676.010009765625);
  });

  it("is not checked while it is recent", async () => {
    storedRow({ teo: "2026-12-24", price_close: 740.22998046875 });
    expect((await fetchLatestMetricsWithFallback(SPY, ["price_close"], "daily"))!.teo).toBe("2026-12-24");
    expect(slice).not.toHaveBeenCalled();
  });
});

describe("a symbol on the ETF store", () => {
  beforeEach(() => {
    vi.mocked(isEtfStoreSymbol).mockResolvedValue(true);
    vi.mocked(createAdminClient).mockReset();
  });

  it("is answered from the ETF store, and the stored row is never read", async () => {
    zarr("2026-12-28", { price_close: 738.5800170898438 });
    expect(await fetchLatestMetricsWithFallback(SPY, ["price_close", "l3_mkt_er"], "daily")).toEqual({
      teo: "2026-12-28",
      metrics: { price_close: 738.5800170898438, l3_mkt_er: null },
    });
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("gives way to the session before when the newest one has no price", async () => {
    slice.mockImplementation((async (o: { endDate: string }) => ({
      rows: [["2026-12-28", null], ["2026-12-24", 740.22998046875]]
        .filter(([teo]) => (teo as string) <= o.endDate)
        .map(([teo, metric_value]) => ({ symbol: SPY, teo, periodicity: "daily", metric_key: "price_close", metric_value })),
      historyStarts: { [SPY]: "2000-01-03" },
    })) as never);
    expect(await fetchLatestMetricsWithFallback(SPY, ["price_close"], "daily")).toEqual({
      teo: "2026-12-24",
      metrics: { price_close: 740.22998046875 },
    });
  });

  it("has no price when the store has none within a week (a fund that ended)", async () => {
    zarr("2026-12-28", { price_close: null });
    expect(await fetchLatestMetricsWithFallback(SPY, ["price_close"], "daily")).toEqual({ teo: "2026-12-28", metrics: { price_close: null } });
  });

  it("has no latest metrics when the store carries none of the figures asked for", async () => {
    slice.mockResolvedValue({ rows: [], historyStarts: {} } as never);
    expect(await fetchLatestMetricsWithFallback(SPY, ["l3_mkt_er", "l3_mkt_hr"], "daily")).toBeNull();
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("is left out of the batch read of the stored rows", async () => {
    const rows = [{ symbol: SPY, teo: "2026-04-08" }, { symbol: "BW-BBG000B9XRY4", teo: "2026-12-28" }];
    const q = { select: () => q, in: () => q, eq: async () => ({ data: rows, error: null }) };
    vi.mocked(createAdminClient).mockReturnValue({ from: () => q } as never);
    vi.mocked(isEtfStoreSymbol).mockImplementation(async (s) => s === SPY);
    expect([...(await fetchBatchLatestSummary([SPY, "BW-BBG000B9XRY4"])).keys()]).toEqual(["BW-BBG000B9XRY4"]);
  });
});

it("counts a date as behind only when it is more than a week before the data date", () => {
  expect(isBehindDataDate("2026-12-21", "2026-12-28")).toBe(false);
  expect(isBehindDataDate("2026-12-20", "2026-12-28")).toBe(true);
});
