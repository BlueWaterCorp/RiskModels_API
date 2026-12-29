import { normalizeTickerNotation } from "@/lib/ticker-aliases";

export const SAME_COMPANY_IDS: Readonly<Record<string, readonly [string, string]>> = {
  ADAMZ: ["BW-C0001273685-S9", "BW-SHTWEQB7ZEF5P"],
  ARMN: ["BW-S49HY6WSM8ESP", "BW-BBG000CXNF22"],
};

export const REVIEWED_COMMON_CLASSES: Readonly<Record<string, string>> = {
  GOOGL: "GOOG", FOX: "FOXA", FWONA: "FWONK", NWS: "NWSA", UHAL: "UHAL-B",
  ZG: "Z", RUSHB: "RUSHA", LBRDA: "LBRDK", BATRA: "BATRK", BELFA: "BELFB",
  UA: "UAA", CENT: "CENTA", "AGM-A": "AGM", LILA: "LILAK", FISK: "ESBA",
  OGCP: "ESBA", BH: "BH-A", SENEB: "SENEA", METCB: "METC", DGICB: "DGICA",
  KELYB: "KELYA", RDIB: "RDI", UONEK: "UONE", "BRK-A": "BRK-B", "HEI-A": "HEI",
  "LEN-B": "LEN", "WSO-B": "WSO", "MKC-V": "MKC", "BF-A": "BF-B", "BIO-B": "BIO",
  "TAP-A": "TAP", "GEF-B": "GEF", "CRD-B": "CRD-A", "HVT-A": "HVT", BBDO: "BBD",
  "CIG-C": "CIG", "AKO-A": "AKO-B",
};

export const WRONG_REGISTRY_LABELS: Readonly<Record<string, string>> = {
  ARTC: "BW-C0001005010",
  PAAC: "BW-C0001764711",
  ARTCW: "BW-C0002086545",
  CCXIW: "BW-C0002074973",
};

type Holder = { symbol: string; name: string | null };

export type TickerRefusal = {
  code: "ticker_reassigned" | "not_covered" | "not_common_class" | "registry_label_wrong";
  message: string;
  current_holder?: Holder;
  former_holder?: Holder & { current_ticker: string | null; ended_on: string | null };
  common_ticker?: string;
};

export function normalizeCik(cik: string | null | undefined): string {
  return cik?.trim().replace(/^0+/, "") ?? "";
}

export function sameCompany(
  ticker: string,
  former: { id: string; cik?: string | null },
  current: { id: string; cik?: string | null; securityClass?: string | null; assetType?: string | null },
): boolean {
  const pair = SAME_COMPANY_IDS[ticker];
  if (pair && former.id !== current.id && pair.includes(former.id) && pair.includes(current.id)) return true;
  const cik = normalizeCik(former.cik);
  return Boolean(cik && cik === normalizeCik(current.cik) &&
    !/warrant|unit|right|prefer|note/i.test([current.securityClass, current.assetType].join(" ")));
}

export function wrongRegistryLabel(ticker: string, symbol: string): TickerRefusal | undefined {
  if (WRONG_REGISTRY_LABELS[ticker] === symbol) {
    return { code: "registry_label_wrong", message: `${ticker} is temporarily unavailable: our ticker record points to the wrong security.` };
  }
}

export function projectionRefusal(ticker: string, common: string): TickerRefusal | undefined {
  if (REVIEWED_COMMON_CLASSES[normalizeTickerNotation(ticker)] !== common) {
    return {
      code: "not_common_class",
      message: `${ticker} has no modelled series of its own, and ${common} common stock's numbers do not apply to it.`,
      common_ticker: common,
    };
  }
}

export function refusalFields(refusal: TickerRefusal | undefined) {
  return refusal ? { reason: refusal.code, refusal } : {};
}
