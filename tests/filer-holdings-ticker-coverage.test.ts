/**
 * RMAPI-47: Berkshire's 2026-09-30 13F (filed 2026-11-16) holds three sibling share classes with no `symbols` row.
 * The share-class projection labels GOOGL; LLYVA and LEN-B are labelled from the security_master mirror, and the
 * response states ticker coverage of the returned rows before any caller normalization.
 *
 * Ids, values and mirror rows are live reads of 2026-12-07 (ds_ph.zarr, security_master).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enrichFilerHoldingsWithL3 } from "@/lib/13f/enrich-filer-holdings";
import { fetchBatchLatestSummary } from "@/lib/dal/risk-engine-v3";
import { resolveDisplayLabels, resolveSecurityMasterLabels } from "@/lib/dal/symbols-batch";
import { buildShareClassPatches } from "@/lib/holdings/share-class-projection";
import type { FilerHoldingsSnapshot } from "@/lib/dal/funds-zarr-reader";

vi.mock("@/lib/dal/risk-engine-v3", () => ({ fetchBatchLatestSummary: vi.fn() }));
vi.mock("@/lib/dal/symbols-batch", () => ({
  resolveDisplayLabels: vi.fn(),
  resolveSecurityMasterLabels: vi.fn(),
}));
vi.mock("@/lib/holdings/share-class-projection", () => ({ buildShareClassPatches: vi.fn() }));

const AAPL = "BW-BBG000B9XRY4";
const GOOGL = "BW-BBG009S39JX6";
const LLYVA = "BW-BBG01HMFL081";
const LENB = "BW-C0000920760";

const SECURITY_MASTER = new Map([
  [GOOGL, { ticker: "GOOGL", name: "Alphabet Inc." }],
  [LLYVA, { ticker: "LLYVA", name: "Liberty Live Holdings, Inc." }],
  [LENB, { ticker: "LEN-B", name: "LENNAR CORP /NEW/" }],
]);

function snapshot(): FilerHoldingsSnapshot {
  return {
    teo: "2026-09-30",
    report_date: "2026-09-30",
    filing_date: "2026-11-16",
    as_of_basis: "filing_date",
    accession_number: "0001193125-26-463399",
    filing_type: null,
    amendment_type: null,
    total_aum_usd: 304_196_581_000,
    aum_in_erm3: 303_507_202_020,
    mapped_aum_usd: 303_507_202_020,
    unresolved_aum_usd: 689_379_305,
    weight_basis: "sum_of_positions",
    n_holdings_returned: 4,
    n_total_holdings: 29,
    holdings: [
      { security_id: GOOGL, adj_mv: 27_110_000_000, weight: 0.089324 },
      { security_id: AAPL, adj_mv: 60_000_000_000, weight: 0.2 },
      { security_id: LLYVA, adj_mv: 472_000_000, weight: 0.001555 },
      { security_id: LENB, adj_mv: 44_000_000, weight: 0.000146 },
    ],
  };
}

beforeEach(() => {
  vi.mocked(fetchBatchLatestSummary).mockResolvedValue(new Map() as never);
  vi.mocked(resolveDisplayLabels).mockResolvedValue(
    new Map([[AAPL, { ticker: "AAPL", name: "Apple Inc." }]]) as never,
  );
  vi.mocked(buildShareClassPatches).mockResolvedValue(
    new Map([[GOOGL, { ticker: "GOOGL", name: "Alphabet Inc. Class A", modelled_as: { security_id: "BW-BBG009S3NB30", ticker: "GOOG", requested_class: "A", modelled_class: "C" } }]]) as never,
  );
  vi.mocked(resolveSecurityMasterLabels).mockImplementation(async (ids) => {
    const out = new Map();
    for (const id of ids) if (SECURITY_MASTER.has(id)) out.set(id, SECURITY_MASTER.get(id));
    return out;
  });
});

describe("filer holdings ticker coverage (RMAPI-47)", () => {
  it("labels sibling-class rows from the security_master mirror", async () => {
    const out = await enrichFilerHoldingsWithL3(snapshot());
    expect(out!.holdings.map((h) => h.ticker)).toEqual(["GOOGL", "AAPL", "LLYVA", "LEN-B"]);
    // Only rows the symbols registry and share-class projection left blank are looked up.
    expect(vi.mocked(resolveSecurityMasterLabels)).toHaveBeenCalledWith([LLYVA, LENB]);
  });

  it("states coverage of every returned row and keeps every row", async () => {
    const out = await enrichFilerHoldingsWithL3(snapshot());
    expect(out!.holdings).toHaveLength(4);
    expect(out!.ticker_coverage).toEqual({
      n_with_ticker: 4,
      n_without_ticker: 0,
      adj_mv_with_ticker: 87_626_000_000,
      adj_mv_without_ticker: 0,
      security_ids_without_ticker: [],
    });
  });

  it("reports a row no source can label, with its value, instead of dropping it", async () => {
    vi.mocked(resolveSecurityMasterLabels).mockResolvedValue(new Map());
    const out = await enrichFilerHoldingsWithL3(snapshot());
    expect(out!.holdings).toHaveLength(4);
    expect(out!.ticker_coverage).toMatchObject({
      n_without_ticker: 2,
      adj_mv_without_ticker: 516_000_000,
      security_ids_without_ticker: [LLYVA, LENB],
    });
  });

  it("passes filed AUM through, including the value that maps to no security", async () => {
    const out = await enrichFilerHoldingsWithL3(snapshot());
    expect(out!.unresolved_aum_usd).toBe(689_379_305);
    expect(out!.weight_basis).toBe("sum_of_positions");
  });
});
