/**
 * Fundamentals lookup with the API's shared ticker resolution (RMAPI-54).
 *
 * The fundamentals store is keyed by its own ticker labels, so a ticker the
 * registry answers through notation (BRK.B), a share-class sibling (GOOGL,
 * answered with GOOG) or a retired ticker missed
 * there and returned 404 while /metrics answered.
 *
 * The store is asked for the requested ticker first, then for its dash spelling
 * (the store's own), so BRK.A and BRK-A always give the same answer. A direct
 * hit checks for holder refusals before serving. A failed store read stays a miss.
 * An answer from the resolver always names the company it belongs to
 * (`answered_by`); one that cannot be named or was not verified is not served
 * (RMAPI-55).
 */
import {
  fundamentalsStoreHas,
  fundamentalsStoreTicker,
  getFundamentalsForTicker,
  type FundamentalsResult,
} from "@/lib/dal/fundamentals-zarr-reader";
import type { TickerRefusal } from "@/lib/identity/ticker-policy";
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
  /** Registry row that answered through the resolver; null when the ticker itself is listed. */
  resolution: ResolvedRow | null;
  /** Registry row used to check a direct store hit and look up its current market cap. */
  directResolution?: ResolvedRow | null;
  /** With `resolution`: whose fundamentals these are. */
  answered_by: AnsweredBy | null;
}

export interface AnsweredBy {
  ticker: string | null;
  name: string | null;
}

/** `GOOGL (data: GOOG, Alphabet Inc)` where only a title fits; the bare ticker otherwise. */
export function fundamentalsTitle(r: Pick<ResolvedFundamentals, "ticker" | "answered_by">): string {
  const who = [r.answered_by?.ticker, r.answered_by?.name].filter(Boolean).join(", ");
  return who ? `${r.ticker} (data: ${who})` : r.ticker;
}

/** Internal labels are not tickers: retired rows (`WB_OLD`, `COG#2`) and symbol ids used as a label (`BW-...`). */
const publicTicker = (t: string | null | undefined): string | null =>
  t && /^(?!BW-)[A-Z][A-Z0-9.-]*$/.test(t) ? t : null;

export async function getResolvedFundamentals(
  ticker: string,
  opts: Parameters<typeof getFundamentalsForTicker>[1],
  refusals?: Map<string, TickerRefusal>,
): Promise<ResolvedFundamentals | null> {
  const dash = dashSpelling(ticker);
  for (const key of new Set([ticker, dash])) {
    const own = await getFundamentalsForTicker(key, opts);
    if (own) {
      const holderRefusals = new Map<string, TickerRefusal>();
      const singleHolderEvidence = new Set<string>();
      const directResolution = await resolveSymbolByTicker(dash, {
        refusals: holderRefusals,
        singleHolderEvidence,
      }).catch(() => null);
      const refusal = holderRefusals.get(dash);
      if (refusal?.code === "ticker_reassigned" || refusal?.code === "not_covered") {
        refusals?.set(dash, refusal);
        return null;
      }
      if (directResolution?.resolution_degraded && !singleHolderEvidence.has(dash)) return null;
      return { ticker, rows: own.rows, storeKey: key, resolution: null, directResolution, answered_by: null };
    }
    if ((await fundamentalsStoreHas(key)) !== false) return null;
  }

  const resolution = await resolveSymbolByTicker(dash, { disclosing: true, refusals });
  if (!resolution || resolution.sibling_delisted || resolution.resolution_degraded) return null;
  const [found, storeTicker] = await Promise.all([
    getFundamentalsForTicker(resolution.symbol, opts),
    fundamentalsStoreTicker(resolution.symbol),
  ]);
  if (!found) return null;
  const answered_by: AnsweredBy = {
    ticker: publicTicker(resolution.modelled_ticker) ?? publicTicker(storeTicker),
    name: resolution.name,
  };
  if (!answered_by.ticker && !answered_by.name) return null;
  // The store may have been republished with the ticker since it was found missing.
  if ((await fundamentalsStoreHas(dash)) !== false) return null;
  const rows = !isShareClassSibling(resolution)
    ? found.rows
    : found.rows.map((row) => {
        const sec_facts = { ...row.sec_facts };
        for (const f of CLASS_SPECIFIC_SEC_FACTS) delete sec_facts[f];
        return { ...row, sec_facts };
      });
  return {
    ticker,
    rows,
    storeKey: resolution.symbol,
    resolution: { ...resolution, ticker },
    answered_by,
  };
}
