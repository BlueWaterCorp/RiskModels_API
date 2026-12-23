/**
 * Two separate answers built from the same POST /decompose response.
 *
 * - `riskCompositionFromDecompose`: where a stock's risk comes from. No ETFs, hedge
 *   ratios or hedge levels, so a question about risk is not answered with a hedge.
 * - `hedgePlanFromDecompose`: the ETF positions that offset it, with each position's
 *   market, sector and subsector weight.
 *
 * The market share is the stock's TOTAL market share: the cascade takes the market out
 * first. The SPY position at L2/L3 is not that share. It is what remains after the market
 * exposure already inside the sector and subsector ETFs.
 */
import type { ApiCallMetadata, ChartDatum, RiskLayer } from "./types.js";

type Rec = Record<string, unknown>;
export type HedgePlanLevelId = "L1" | "L2" | "L3";

const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const pct1 = (x: number) => {
  const r = Math.round(x * 1000) / 10;
  return r === 0 ? 0 : r;
};

/** GICS sector names by sector SPDR, so a risk answer can name the sector, not the ETF. */
const SECTOR_NAMES: Record<string, string> = {
  XLB: "materials",
  XLC: "communication services",
  XLE: "energy",
  XLF: "financials",
  XLI: "industrials",
  XLK: "technology",
  XLP: "consumer staples",
  XLRE: "real estate",
  XLU: "utilities",
  XLV: "health care",
  XLY: "consumer discretionary",
};

export interface RiskShare {
  layer: RiskLayer;
  label: string;
  /** Share of trailing-year return variance, percent. An estimate below zero is reported as 0. */
  share_of_risk_pct: number | null;
}

export interface RiskCompositionResult {
  ticker?: string;
  data_as_of?: string;
  window: string;
  risk_shares: RiskShare[];
  notes: string[];
  chart_data: ChartDatum[];
  suggested_chart: "stacked_bar";
  plain_english: string;
  api_call: ApiCallMetadata;
}

export interface HedgePlanPosition {
  etf: string;
  side: "short" | "long";
  /** ETF position as a percent of the stock position; negative is short. */
  position_pct: number;
  /** Present when the caller gave a position size. Always positive; see `side`. */
  dollars?: number;
  market_wt_pct: number | null;
  sector_wt_pct: number | null;
  subsector_wt_pct: number | null;
}

export interface HedgePlanLevel {
  level: HedgePlanLevelId;
  etfs: string[];
  is_model_pick: boolean;
  positions: HedgePlanPosition[];
  total_market_wt_pct: number;
  total_sector_wt_pct: number;
  total_subsector_wt_pct: number;
  /** Sum of the absolute ETF positions, percent of the stock position. */
  etf_trades_pct: number;
  /** Share of the stock's trailing-year variance left after the hedge, percent. */
  risk_left_pct: number | null;
}

export interface HedgePlanResult {
  ticker?: string;
  data_as_of?: string;
  position: string;
  model_pick: HedgePlanLevelId | null;
  model_pick_reduces_risk: boolean | null;
  hedge_levels: HedgePlanLevel[];
  notes: string[];
  plain_english: string;
  api_call: ApiCallMetadata;
}

function asOf(raw: unknown): string | undefined {
  return isRecord(raw) ? (str(raw.data_as_of) ?? str(raw.teo) ?? undefined) : undefined;
}

const SHAPED_KEYS = new Set([
  "ticker", "symbol", "data_as_of", "teo", "exposure", "hedge", "hedge_levels",
  "data_quality_flags", "_metadata", "_data_health", "_agent", "_cost_usd",
]);

/**
 * Every other field of the REST body, so an identity disclosure (share-class substitution,
 * reassigned ticker, degraded resolution) is never dropped, including ones added later.
 */
function disclosures(raw: unknown): Rec {
  if (!isRecord(raw)) return {};
  const out: Rec = Object.fromEntries(Object.entries(raw).filter(([key]) => !SHAPED_KEYS.has(key)));
  if (Array.isArray(raw.data_quality_flags) && raw.data_quality_flags.length > 0) {
    out.data_quality_flags = raw.data_quality_flags;
  }
  return out;
}

export function riskCompositionFromDecompose(raw: unknown, apiCall: ApiCallMetadata): RiskCompositionResult {
  const record: Rec = isRecord(raw) ? raw : {};
  const ticker = str(record.ticker) ?? undefined;
  const exposure: Rec = isRecord(record.exposure) ? record.exposure : {};
  const er = (layer: RiskLayer) => {
    const item = exposure[layer];
    return isRecord(item) ? num(item.er) : null;
  };
  const sectorEtf = isRecord(exposure.sector) ? str(exposure.sector.hedge_etf) : null;
  const sectorName = sectorEtf ? SECTOR_NAMES[sectorEtf] : undefined;
  const labels: Record<RiskLayer, string> = {
    market: "Overall market",
    sector: sectorName ? `${sectorName.charAt(0).toUpperCase()}${sectorName.slice(1)} sector` : "Sector",
    subsector: "Subsector",
    residual: "Residual",
  };
  const layers: RiskLayer[] = ["market", "sector", "subsector", "residual"];
  const risk_shares = layers.map((layer) => {
    const value = er(layer);
    return { layer, label: labels[layer], share_of_risk_pct: value === null ? null : Math.max(0, pct1(value)) };
  });
  const belowZero = layers.filter((layer) => (er(layer) ?? 0) < 0).map((layer) => labels[layer].toLowerCase());

  const notes = [
    "Shares are of return variance over the trailing year. The overall market share is the stock's total market share; sector is what the sector adds beyond the market, and subsector what the subsector adds beyond both.",
    "Residual is the part none of these layers explains. It includes company-specific moves and any shared influence the model does not capture.",
  ];
  if (belowZero.length > 0) {
    notes.push(
      `The estimate for ${belowZero.join(" and ")} was slightly below zero, which means no measurable effect; it is shown as 0, so the shares can add to a little over 100.`,
    );
  }

  return {
    ticker,
    data_as_of: asOf(raw),
    ...disclosures(raw),
    window: "trailing year (252 trading days)",
    risk_shares,
    notes,
    chart_data: risk_shares.map((s) => ({
      label: s.label,
      ticker,
      layer: s.layer,
      metric: "explained_risk",
      value: s.share_of_risk_pct === null ? null : s.share_of_risk_pct / 100,
      unit: "fraction",
      series: ticker,
      color_hint: s.layer,
    })),
    suggested_chart: "stacked_bar",
    plain_english: riskSentence(ticker ?? "this stock", sectorName, er),
    api_call: apiCall,
  };
}

function riskSentence(ticker: string, sectorName: string | undefined, er: (l: RiskLayer) => number | null): string {
  const [m, s, u, r] = [er("market"), er("sector"), er("subsector"), er("residual")];
  if (m === null || s === null || u === null || r === null) {
    return `The split of ${ticker}'s risk is incomplete for the latest date.`;
  }
  const share = (x: number) => (x < 0.01 ? "about 0%" : `${Math.round(x * 100)}%`);
  const sector = sectorName ? `the ${sectorName} sector` : "its sector";
  return (
    (m < 0.01
      ? `Almost none of ${ticker}'s risk came from the overall market over the past year (about 0%).`
      : `The overall market explained ${share(m)} of ${ticker}'s risk over the past year.`) +
    ` Beyond the market, ${sector} explained ${share(s)} and its subsector ${share(u)}. The other ${share(r)} is residual, meaning none of these explains it. This describes the past year and is not a forecast.`
  );
}

type Snapshot = { m: number; s: number; u: number; left: number | null; etfs: Rec };

function readLevel(levels: Rec, id: HedgePlanLevelId): Snapshot | null {
  const snap = levels[id];
  if (!isRecord(snap) || !isRecord(snap.hedge_etfs)) return null;
  const m = num(snap.market_hr);
  const s = num(snap.sector_hr);
  const u = num(snap.subsector_hr);
  if (m === null || (id !== "L1" && s === null) || (id === "L3" && u === null)) return null;
  return { m, s: s ?? 0, u: u ?? 0, left: num(snap.residual_er), etfs: snap.hedge_etfs };
}

/** Below this sector hedge ratio the sector ETF's market weight at L3 is a ratio of two noise terms. */
const MIN_SECTOR_HR = 0.05;

/**
 * Splits each ETF position into market, sector and subsector weight, using only the published
 * hedge ratios (negative is short). From the L2 and L3 hedge-ratio identities:
 *   sector ETF at L2:     market = m1 - m2
 *   sector ETF at L3:     market = s3 * (m1 - m2) / s2
 *   subsector ETF at L3:  subsector = u3, sector = s2 - s3, market = m1 - m3 - (sector ETF's market)
 * so every level totals m1 (market), s2 (sector) and u3 (subsector): minus the stock's own exposure.
 */
function weightRows(id: HedgePlanLevelId, l1: Snapshot, l2: Snapshot | null, at: Snapshot) {
  const rows: Array<{ etf: string | null; pos: number; m: number | null; s: number; u: number }> = [
    { etf: str(at.etfs.market), pos: at.m, m: at.m, s: 0, u: 0 },
  ];
  if (id === "L2") rows.push({ etf: str(at.etfs.sector), pos: at.s, m: l1.m - at.m, s: at.s, u: 0 });
  if (id === "L3" && l2) {
    const sectorMarket = Math.abs(l2.s) >= MIN_SECTOR_HR ? (at.s * (l1.m - l2.m)) / l2.s : null;
    rows.push({ etf: str(at.etfs.sector), pos: at.s, m: sectorMarket, s: at.s, u: 0 });
    rows.push({
      etf: str(at.etfs.subsector),
      pos: at.u,
      m: sectorMarket === null ? null : l1.m - at.m - sectorMarket,
      s: l2.s - at.s,
      u: at.u,
    });
  }
  return rows;
}

export function hedgePlanFromDecompose(raw: unknown, apiCall: ApiCallMetadata, dollars?: number): HedgePlanResult {
  const record: Rec = isRecord(raw) ? raw : {};
  const ticker = str(record.ticker) ?? undefined;
  const levels: Rec = isRecord(record.hedge_levels) ? record.hedge_levels : {};
  const pick = levels.recommended_level;
  const model_pick = pick === "L1" || pick === "L2" || pick === "L3" ? pick : null;
  const l1 = readLevel(levels, "L1");
  const l2 = readLevel(levels, "L2");
  let unsplit = false;

  const hedge_levels: HedgePlanLevel[] = [];
  for (const id of ["L1", "L2", "L3"] as const) {
    const at = id === "L1" ? l1 : id === "L2" ? l2 : readLevel(levels, "L3");
    if (!l1 || !at || (id === "L3" && !l2)) continue;
    // One row per ETF: a stock whose sector and subsector hedge share an ETF gets one position.
    const merged = new Map<string, { pos: number; m: number | null; s: number; u: number }>();
    let named = true;
    for (const row of weightRows(id, l1, l2, at)) {
      if (!row.etf) {
        if (row.pos !== 0) named = false;
        continue;
      }
      const prev = merged.get(row.etf);
      merged.set(row.etf, {
        pos: (prev?.pos ?? 0) + row.pos,
        m: prev === undefined ? row.m : prev.m === null || row.m === null ? null : prev.m + row.m,
        s: (prev?.s ?? 0) + row.s,
        u: (prev?.u ?? 0) + row.u,
      });
    }
    if (!named) continue;
    const entries = [...merged.entries()].filter(([, v]) => v.pos !== 0);
    if (entries.some(([, v]) => v.m === null)) unsplit = true;
    hedge_levels.push({
      level: id,
      etfs: entries.map(([etf]) => etf),
      is_model_pick: id === model_pick,
      positions: entries
        .sort((a, b) => Math.abs(b[1].pos) - Math.abs(a[1].pos))
        .map(([etf, v]) => ({
          etf,
          side: v.pos < 0 ? ("short" as const) : ("long" as const),
          position_pct: pct1(v.pos),
          ...(dollars !== undefined ? { dollars: Math.round(Math.abs(v.pos) * dollars) } : {}),
          market_wt_pct: v.m === null ? null : pct1(v.m),
          sector_wt_pct: pct1(v.s),
          subsector_wt_pct: pct1(v.u),
        })),
      total_market_wt_pct: pct1(l1.m),
      total_sector_wt_pct: id === "L1" || !l2 ? 0 : pct1(l2.s),
      total_subsector_wt_pct: id === "L3" ? pct1(at.u) : 0,
      etf_trades_pct: pct1(entries.reduce((sum, [, v]) => sum + Math.abs(v.pos), 0)),
      risk_left_pct: at.left === null ? null : pct1(at.left),
    });
  }

  const chosen = hedge_levels.find((l) => l.is_model_pick);
  const reduces = chosen && chosen.risk_left_pct !== null ? chosen.risk_left_pct < 99 : null;
  const notes = [
    "Positions are for a long stock position; for a short one, flip every side. Percentages are of the stock position, and a negative position is short.",
    "Weights are exposures, not shares of risk. Each ETF also carries some of the exposure of the layers above it, so at L2 and L3 the SPY position is only the market exposure left after the other ETFs. It is not the stock's market risk.",
    "Risk left is the share of the stock's trailing-year return variance that remained with the hedge on. It is a fit to past data, not a forecast, and excludes trading costs.",
    "The model pick comes from a trained rule that sets the expected reduction in risk against the size of the hedge.",
  ];
  if (unsplit) {
    notes.push("The sector hedge is too small to split market exposure between the sector and subsector ETFs, so those market weights are null. The totals are still exact.");
  }

  return {
    ticker,
    data_as_of: asOf(raw),
    ...disclosures(raw),
    position: dollars !== undefined ? `long ${usd(dollars)} of ${ticker ?? "the stock"}` : `long ${ticker ?? "the stock"}`,
    model_pick: chosen ? model_pick : null,
    model_pick_reduces_risk: reduces,
    hedge_levels,
    notes,
    plain_english: hedgeSentence(ticker ?? "this stock", hedge_levels, chosen, reduces, dollars),
    api_call: apiCall,
  };
}

const usd = (value: number) => `$${Math.round(value).toLocaleString("en-US")}`;

function hedgeSentence(
  ticker: string,
  levels: HedgePlanLevel[],
  chosen: HedgePlanLevel | undefined,
  reduces: boolean | null,
  dollars: number | undefined,
): string {
  if (levels.length === 0) return `No ETF hedge is available for ${ticker} on the latest date.`;
  const legs = (level: HedgePlanLevel) =>
    level.positions
      .map((p) =>
        dollars !== undefined
          ? `${p.side} ${usd(p.dollars ?? 0)} of ${p.etf}`
          : `${p.side} ${p.etf} worth ${Math.abs(p.position_pct)}% of the position`,
      )
      .join(", ");
  const left = (level: HedgePlanLevel) => `${level.risk_left_pct}% of its variance`;
  const position = dollars !== undefined ? `a ${usd(dollars)} long position in ${ticker}` : `a long position in ${ticker}`;
  if (!chosen) return `The model has no recommended hedge level for ${ticker}; hedge_levels lists the ones it can build for ${position}.`;

  let text = `For ${position}, the model picks ${chosen.level}: ${legs(chosen)}.`;
  if (reduces === true) return `${text} Over the past year that hedge left ${left(chosen)}.`;
  if (reduces === null) return text;
  text += " Over the past year that hedge did not reduce the stock's risk.";
  // For comparison only: the smallest hedge within 5 points of the lowest risk left.
  const scored = levels.filter((l) => l.risk_left_pct !== null && l.risk_left_pct < 90);
  const best = Math.min(...scored.map((l) => l.risk_left_pct as number));
  const other = scored
    .filter((l) => (l.risk_left_pct as number) <= best + 5)
    .sort((a, b) => a.etf_trades_pct - b.etf_trades_pct)[0];
  return other ? `${text} For comparison, ${other.level} (${legs(other)}) left ${left(other)}.` : text;
}
