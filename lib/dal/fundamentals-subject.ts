/**
 * Fundamentals lookup with the API's shared ticker resolution (RMAPI-54).
 *
 * The fundamentals store is keyed by its own ticker labels, so a ticker the
 * registry answers through notation (BRK.B) or a share-class sibling (GOOGL,
 * answered with GOOG) missed there and returned 404 while /metrics answered.
 *
 * The store is asked for the requested ticker first, so every ticker it knows
 * is answered exactly as before; only a miss goes through the resolver.
 * Renamed, reassigned and delisted tickers (FB, SPLG, CTRA) are still not found:
 * they need a disclosure that names the answering company (RMAPI-55).
 */
import {
  getFundamentalsForTicker,
  type FundamentalsResult,
} from "@/lib/dal/fundamentals-zarr-reader";
import { resolveSymbolByTicker } from "@/lib/dal/risk-engine-v3";
import { isShareClassSibling } from "@/lib/dal/resolution-disclosure";

type ResolvedRow = NonNullable<Awaited<ReturnType<typeof resolveSymbolByTicker>>>;

/**
 * SEC facts stated per share or counted in shares of one class. They are not
 * served under a sibling class's ticker: BRK-B's EPS is not BRK-A's.
 */
const CLASS_SPECIFIC_SEC_FACTS = ["eps_basic", "eps_diluted", "shares_outstanding_sec"] as const;

const letters = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Same security, other notation (BRK.B and BRK-B). */
function isNotationOf(ticker: string, row: ResolvedRow): boolean {
  return !row.resolved_via && row.ticker !== ticker && letters(row.ticker) === letters(ticker);
}

export interface ResolvedFundamentals extends FundamentalsResult {
  /** Key that found the row in the store: the ticker, or the resolved symbol id. Never serve it. */
  storeKey: string;
  /** Registry row that answered, when the requested ticker itself was not in the store. */
  resolution: ResolvedRow | null;
}

export async function getResolvedFundamentals(
  ticker: string,
  opts: Parameters<typeof getFundamentalsForTicker>[1],
): Promise<ResolvedFundamentals | null> {
  const direct = await getFundamentalsForTicker(ticker, opts);
  if (direct) return { ...direct, storeKey: ticker, resolution: null };

  const resolution = await resolveSymbolByTicker(ticker);
  if (!resolution) return null;
  if (!isShareClassSibling(resolution) && !isNotationOf(ticker, resolution)) return null;
  const result = await getFundamentalsForTicker(resolution.symbol, opts);
  if (!result) return null;

  const rows = isShareClassSibling(resolution)
    ? result.rows.map((row) => {
        const sec_facts = { ...row.sec_facts };
        for (const f of CLASS_SPECIFIC_SEC_FACTS) delete sec_facts[f];
        return { ...row, sec_facts };
      })
    : result.rows;
  return { ticker, rows, storeKey: resolution.symbol, resolution };
}
