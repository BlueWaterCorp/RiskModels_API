/** An ETF row left in `security_history_latest` is not served by the two routes that read the table directly. */
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

const ROWS = [
  { symbol: "BW-BBG000BDTBL9", teo: "2026-04-08", periodicity: "daily" }, // SPY
  { symbol: "BW-BBG000B9XRY4", teo: "2026-12-28", periodicity: "daily" }, // AAPL
];
vi.mock("@/lib/dal/zarr-reader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dal/zarr-reader")>()),
  isEtfStoreSymbol: async (s: string) => s === "BW-BBG000BDTBL9",
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        in: () => ({ eq: async () => ({ data: ROWS, error: null }) }),
        eq: (_: string, symbol: string) => ({
          eq: () => ({ maybeSingle: async () => ({ data: ROWS.find((r) => r.symbol === symbol) ?? null, error: null }) }),
        }),
      }),
    }),
  }),
}));

import { POST } from "@/app/api/data/security-history/batch/route";
import { GET } from "@/app/api/data/security-history/latest/[symbol]/route";

const get = (symbol: string) =>
  GET(new NextRequest(`http://localhost/api/data/security-history/latest/${symbol}`), { params: Promise.resolve({ symbol }) });

it("single: 404 for the ETF, the row for the stock", async () => {
  expect((await get("BW-BBG000BDTBL9")).status).toBe(404);
  expect(await (await get("BW-BBG000B9XRY4")).json()).toMatchObject({ teo: "2026-12-28" });
});

it("batch: the ETF is left out", async () => {
  const res = await POST(new NextRequest("http://localhost/api/data/security-history/batch", {
    method: "POST", body: JSON.stringify({ symbols: ROWS.map((r) => r.symbol), latest: true }),
  }));
  expect(Object.keys((await res.json()).results)).toEqual(["BW-BBG000B9XRY4"]);
});
