/**
 * Fundamentals lookup with the API's shared ticker resolution (RMAPI-54).
 *
 * The fundamentals store is keyed by its own ticker labels, so a ticker the
 * registry answers through notation (BRK.B) or a share-class sibling (GOOGL,
 * answered with GOOG) missed there and returned 404 while /metrics answered.
 *
 * The store is asked for the requested ticker first, then for its dash spelling
 * (the store's own), so BRK.A and BRK-A always give the same answer. Only a ticker
 * the store definitely does not list goes to the resolver: a failed read stays a
 * miss, never another security's data.
 * Renamed, reassigned and delisted tickers (FB, SPLG, CTRA) are still not found:
 * they need a disclosure that names the answering company (RMAPI-55).
 */
import {
  fundamentalsStoreHas,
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

/** BRK.B -> BRK-B, the spelling the store and the registry use; other tickers unchanged. */
export function dashSpelling(ticker: string): string {
  return /^[A-Z]+\.[A-Z]$/.test(ticker) ? ticker.replace(".", "-") : ticker;
}

export interface ResolvedFundamentals extends FundamentalsResult {
  /** Key that found the row in the store: the ticker, its dash spelling, or the sibling's symbol id. Never serve it. */
  storeKey: string;
  /** Registry row of the sibling class that answered; null when the security itself did. */
  resolution: ResolvedRow | null;
}

export async function getResolvedFundamentals(
  ticker: string,
  opts: Parameters<typeof getFundamentalsForTicker>[1],
): Promise<ResolvedFundamentals | null> {
  const dash = dashSpelling(ticker);
  for (const key of new Set([ticker, dash])) {
    const own = await getFundamentalsForTicker(key, opts);
    if (own) return { ticker, rows: own.rows, storeKey: key, resolution: null };
    if ((await fundamentalsStoreHas(key)) !== false) return null;
  }

  const resolution = await resolveSymbolByTicker(dash);
  if (!resolution || !isShareClassSibling(resolution) || resolution.sibling_delisted) return null;
  const sibling = await getFundamentalsForTicker(resolution.symbol, opts);
  if (!sibling) return null;
  // The store may have been republished with the ticker since it was found missing.
  if ((await fundamentalsStoreHas(dash)) !== false) return null;
  const rows = sibling.rows.map((row) => {
    const sec_facts = { ...row.sec_facts };
    for (const f of CLASS_SPECIFIC_SEC_FACTS) delete sec_facts[f];
    return { ...row, sec_facts };
  });
  return { ticker, rows, storeKey: resolution.symbol, resolution: { ...resolution, ticker } };
}
